using System.Net.Http;
using System.Text.Json;

namespace HeatTreatmentAdminHost;

internal sealed partial class AdminPanelForm
{
    private readonly SemaphoreSlim _collectorInstallGate = new(1, 1);
    private string? _activeCollectorInstallOperationId;
    private static readonly HttpClient CollectorInstallClient = new(new HttpClientHandler { UseProxy = false, UseCookies = false })
        { Timeout = TimeSpan.FromSeconds(30) };

    private static string SanitizeCollectorInstallCode(string? code) => code switch
    {
        "COLLECTOR_PACKAGE_NOT_FOUND" => "COLLECTOR_PACKAGE_NOT_FOUND",
        "COLLECTOR_INSTALL_INVALID_SOURCE" => "COLLECTOR_INSTALL_INVALID_SOURCE",
        "COLLECTOR_INSTALL_CANCELLED" => "COLLECTOR_INSTALL_CANCELLED",
        "COLLECTOR_INSTALL_NOT_FOUND" => "COLLECTOR_INSTALL_NOT_FOUND",
        "COLLECTOR_NOT_INSTALLED" => "COLLECTOR_NOT_INSTALLED",
        "COLLECTOR_UNINSTALL_FAILED" => "COLLECTOR_UNINSTALL_FAILED",
        "COLLECTOR_INSTALL_FAILED" => "COLLECTOR_INSTALL_FAILED",
        "BUSY" => "BUSY",
        "AUTH_REQUIRED" => "AUTH_REQUIRED",
        "PERMISSION_DENIED" => "PERMISSION_DENIED",
        "DESKTOP_CONTROL_UNCONFIRMED" => "DESKTOP_CONTROL_UNCONFIRMED",
        _ => "COLLECTOR_INSTALL_FAILED"
    };

    private static string SanitizeCollectorInstallState(string? state) => state switch
    {
        "running" => "running",
        "paused" => "paused",
        "completed" => "completed",
        "failed" => "failed",
        _ => "failed"
    };

    private static string SanitizeCollectorInstallAction(string? action) => action switch
    {
        "uninstall" => "uninstall",
        _ => "install"
    };

    private static string SanitizeCollectorInstallStage(string? stage)
    {
        if (string.IsNullOrWhiteSpace(stage)) return "";
        var trimmed = stage.Trim();
        if (trimmed.Length > 120) trimmed = trimmed[..120];
        if (trimmed.Contains(":\\") || trimmed.Contains("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.Contains("https://", StringComparison.OrdinalIgnoreCase))
            return "正在处理采集插件…";
        return trimmed;
    }

    private Uri ResolveDesktopControlOrigin()
    {
        if (!Uri.TryCreate(_options.DesktopControlUrl, UriKind.Absolute, out var origin)
            || origin.Scheme != "http" || !origin.IsLoopback || string.IsNullOrEmpty(_options.DesktopControlToken))
            throw new InvalidOperationException("本机桌面控制通道不可用");
        return origin;
    }

    private async Task HandleCollectorPluginInstallActionAsync(JsonElement root)
    {
        var requestId = root.TryGetProperty("requestId", out var id) && id.ValueKind == JsonValueKind.String ? id.GetString() : null;
        if (!ServiceConnectionPolicy.IsRequestId(requestId)) return;
        var mode = root.TryGetProperty("mode", out var modeEl) && modeEl.ValueKind == JsonValueKind.String
            ? modeEl.GetString() : "start";

        if (mode is "status" or "pause" or "resume" or "cancel")
        {
            await HandleCollectorPluginOperationControlAsync(requestId!, mode!, root);
            return;
        }
        if (mode is not ("start" or "uninstall"))
        {
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = "COLLECTOR_INSTALL_FAILED" });
            return;
        }

        if (!await _collectorInstallGate.WaitAsync(0))
        {
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = "BUSY" });
            return;
        }
        var failureCode = "SESSION_CHECK_FAILED";
        try
        {
            var (_, session) = await ReadServiceSessionAsync();
            failureCode = "PERMISSION_DENIED";
            if (!ServiceConnectionPolicy.Allows(session, "collector_center_data"))
                throw new InvalidOperationException("当前会话未登录或没有采集配置编辑权限");

            failureCode = "DESKTOP_CONTROL_UNCONFIRMED";
            var origin = ResolveDesktopControlOrigin();
            var route = mode == "uninstall" ? "collector-plugin/uninstall" : "collector-plugin/install";
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, route));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            using var response = await CollectorInstallClient.SendAsync(request, _pipeCancellation.Token);
            var body = await response.Content.ReadAsStringAsync(_pipeCancellation.Token);
            if (body.Length > 65536) throw new InvalidOperationException("桌面控制响应过大");
            using var document = JsonDocument.Parse(body);
            var payload = document.RootElement;
            var operationId = payload.TryGetProperty("operationId", out var opEl) && opEl.ValueKind == JsonValueKind.String
                ? opEl.GetString() : null;
            if (response.IsSuccessStatusCode
                && payload.TryGetProperty("success", out var successEl) && successEl.ValueKind == JsonValueKind.True
                && payload.TryGetProperty("accepted", out var acceptedEl) && acceptedEl.ValueKind == JsonValueKind.True
                && ServiceConnectionPolicy.IsOperationId(operationId))
            {
                _activeCollectorInstallOperationId = operationId;
                PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = true, accepted = true, operationId });
                return;
            }
            var serverCode = payload.TryGetProperty("code", out var codeEl) && codeEl.ValueKind == JsonValueKind.String
                ? codeEl.GetString() : null;
            var safeCode = SanitizeCollectorInstallCode(serverCode);
            try { AdminHostLog.Write($"[CollectorInstall] mode={mode} result=rejected code={safeCode}"); } catch { }
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = safeCode });
        }
        catch (Exception error)
        {
            var httpStatus = error is HttpRequestException httpError && httpError.StatusCode.HasValue
                ? (int)httpError.StatusCode.Value : (int?)null;
            var code = httpStatus switch
            {
                401 => "AUTH_REQUIRED",
                403 => "PERMISSION_DENIED",
                _ => SanitizeCollectorInstallCode(failureCode)
            };
            try { AdminHostLog.Write($"[CollectorInstall] mode={mode} result=error code={code}"); } catch { }
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code });
        }
        finally
        {
            _collectorInstallGate.Release();
        }
    }

    private async Task HandleCollectorPluginOperationControlAsync(string requestId, string mode, JsonElement root)
    {
        var operationId = root.TryGetProperty("operationId", out var opEl) && opEl.ValueKind == JsonValueKind.String
            ? opEl.GetString() : null;
        if (!ServiceConnectionPolicy.IsOperationId(operationId)
            || string.IsNullOrEmpty(_activeCollectorInstallOperationId)
            || !string.Equals(operationId, _activeCollectorInstallOperationId, StringComparison.Ordinal))
        {
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = "COLLECTOR_INSTALL_NOT_FOUND" });
            return;
        }
        try
        {
            var origin = ResolveDesktopControlOrigin();
            var isStatus = mode == "status";
            var path = isStatus ? $"collector-plugin/install/{operationId}" : $"collector-plugin/install/{operationId}/{mode}";
            using var request = new HttpRequestMessage(isStatus ? HttpMethod.Get : HttpMethod.Post, new Uri(origin, path));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            using var response = await CollectorInstallClient.SendAsync(request, _pipeCancellation.Token);
            var body = await response.Content.ReadAsStringAsync(_pipeCancellation.Token);
            if (body.Length > 65536) throw new InvalidOperationException("桌面控制响应过大");
            using var document = JsonDocument.Parse(body);
            var payload = document.RootElement;
            if (!response.IsSuccessStatusCode || !payload.TryGetProperty("success", out var okEl) || okEl.ValueKind != JsonValueKind.True)
            {
                var errCode = payload.TryGetProperty("code", out var cEl) && cEl.ValueKind == JsonValueKind.String ? cEl.GetString() : null;
                PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = SanitizeCollectorInstallCode(errCode) });
                return;
            }
            var action = SanitizeCollectorInstallAction(payload.TryGetProperty("action", out var aEl) && aEl.ValueKind == JsonValueKind.String ? aEl.GetString() : null);
            var state = SanitizeCollectorInstallState(payload.TryGetProperty("state", out var stEl) && stEl.ValueKind == JsonValueKind.String ? stEl.GetString() : null);
            var progress = payload.TryGetProperty("progress", out var pEl) && pEl.TryGetInt32(out var pVal)
                ? Math.Clamp(pVal, 0, 100) : 0;
            var stage = SanitizeCollectorInstallStage(payload.TryGetProperty("stage", out var sgEl) && sgEl.ValueKind == JsonValueKind.String ? sgEl.GetString() : null);
            var canPause = payload.TryGetProperty("canPause", out var cpEl) && cpEl.ValueKind == JsonValueKind.True;
            var canCancel = payload.TryGetProperty("canCancel", out var ccEl) && ccEl.ValueKind == JsonValueKind.True;
            var code = payload.TryGetProperty("code", out var cdEl) && cdEl.ValueKind == JsonValueKind.String
                ? SanitizeCollectorInstallCode(cdEl.GetString()) : null;
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = true, action, state, progress, stage, canPause, canCancel, code });
        }
        catch
        {
            PostServiceResult(new { type = "collector_plugin_install_result", requestId, success = false, code = "DESKTOP_CONTROL_UNCONFIRMED" });
        }
    }
}
