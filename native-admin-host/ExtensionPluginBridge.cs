using System.Collections.Concurrent;
using System.Net.Http;
using System.Text.Json;

namespace HeatTreatmentAdminHost;

internal sealed partial class AdminPanelForm
{
    private readonly SemaphoreSlim _extensionPluginGate = new(1, 1);
    private readonly ConcurrentDictionary<string, string> _activeExtensionOperations = new(StringComparer.Ordinal);
    private static readonly HttpClient ExtensionPluginClient = new(new HttpClientHandler { UseProxy = false, UseCookies = false })
        { Timeout = TimeSpan.FromSeconds(30) };

    private static bool IsKnownExtensionPluginId(string? pluginId) => pluginId is "collector" or "screen-cast";

    private static string SanitizeExtensionPluginCode(string? code) => code switch
    {
        "COLLECTOR_PACKAGE_NOT_FOUND" => "COLLECTOR_PACKAGE_NOT_FOUND",
        "COLLECTOR_INSTALL_INVALID_SOURCE" => "COLLECTOR_INSTALL_INVALID_SOURCE",
        "COLLECTOR_INSTALL_CANCELLED" => "COLLECTOR_INSTALL_CANCELLED",
        "COLLECTOR_INSTALL_NOT_FOUND" => "COLLECTOR_INSTALL_NOT_FOUND",
        "COLLECTOR_NOT_INSTALLED" => "COLLECTOR_NOT_INSTALLED",
        "COLLECTOR_UNINSTALL_FAILED" => "COLLECTOR_UNINSTALL_FAILED",
        "COLLECTOR_INSTALL_FAILED" => "COLLECTOR_INSTALL_FAILED",
        "SCREEN_CAST_PACKAGE_NOT_FOUND" => "SCREEN_CAST_PACKAGE_NOT_FOUND",
        "SCREEN_CAST_INSTALL_INVALID_SOURCE" => "SCREEN_CAST_INSTALL_INVALID_SOURCE",
        "SCREEN_CAST_INSTALL_CANCELLED" => "SCREEN_CAST_INSTALL_CANCELLED",
        "SCREEN_CAST_NOT_INSTALLED" => "SCREEN_CAST_NOT_INSTALLED",
        "SCREEN_CAST_INSTALL_FAILED" => "SCREEN_CAST_INSTALL_FAILED",
        "SCREEN_CAST_UNINSTALL_FAILED" => "SCREEN_CAST_UNINSTALL_FAILED",
        "PLUGIN_OPERATION_NOT_FOUND" => "PLUGIN_OPERATION_NOT_FOUND",
        "PLUGIN_CATALOG_FAILED" => "PLUGIN_CATALOG_FAILED",
        "PLUGIN_FOLDER_UNAVAILABLE" => "PLUGIN_FOLDER_UNAVAILABLE",
        "BUSY" => "BUSY",
        "AUTH_REQUIRED" => "AUTH_REQUIRED",
        "PERMISSION_DENIED" => "PERMISSION_DENIED",
        "DESKTOP_CONTROL_UNCONFIRMED" => "DESKTOP_CONTROL_UNCONFIRMED",
        _ => "PLUGIN_OPERATION_FAILED"
    };

    private static string SanitizeExtensionPluginStage(string? stage)
    {
        if (string.IsNullOrWhiteSpace(stage)) return "";
        var trimmed = stage.Trim();
        if (trimmed.Length > 120) trimmed = trimmed[..120];
        if (trimmed.Contains(":\\") || trimmed.Contains("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.Contains("https://", StringComparison.OrdinalIgnoreCase))
            return "正在处理扩展插件…";
        return trimmed;
    }

    private static string SanitizeShortString(JsonElement element, string property, int maxLength = 40)
    {
        if (!element.TryGetProperty(property, out var value) || value.ValueKind != JsonValueKind.String) return "";
        var text = value.GetString()?.Trim() ?? "";
        if (text.Length > maxLength) text = text[..maxLength];
        if (text.Contains(":\\") || text.Contains("http://", StringComparison.OrdinalIgnoreCase)
            || text.Contains("https://", StringComparison.OrdinalIgnoreCase)) return "";
        return text;
    }

    private static long SanitizeNonNegativeLong(JsonElement element, string property)
    {
        if (!element.TryGetProperty(property, out var value) || !value.TryGetInt64(out var parsed)) return 0;
        return Math.Max(0, parsed);
    }

    private static bool SanitizeBool(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.True;

    private async Task HandleExtensionPluginActionAsync(JsonElement root)
    {
        var requestId = root.TryGetProperty("requestId", out var id) && id.ValueKind == JsonValueKind.String ? id.GetString() : null;
        if (!ServiceConnectionPolicy.IsRequestId(requestId)) return;
        var mode = root.TryGetProperty("mode", out var modeEl) && modeEl.ValueKind == JsonValueKind.String
            ? modeEl.GetString() : "";

        if (mode == "catalog")
        {
            await HandleExtensionPluginCatalogAsync(requestId!);
            return;
        }

        if (mode == "open_folder")
        {
            await HandleExtensionPluginOpenFolderAsync(requestId!);
            return;
        }

        var pluginId = root.TryGetProperty("pluginId", out var pidEl) && pidEl.ValueKind == JsonValueKind.String
            ? pidEl.GetString() : null;
        if (!IsKnownExtensionPluginId(pluginId))
        {
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "PLUGIN_OPERATION_FAILED" });
            return;
        }

        if (mode is "status" or "pause" or "resume" or "cancel")
        {
            await HandleExtensionPluginOperationControlAsync(requestId!, pluginId!, mode, root);
            return;
        }
        if (mode is not ("install" or "uninstall"))
        {
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "PLUGIN_OPERATION_FAILED" });
            return;
        }

        if (!await _extensionPluginGate.WaitAsync(0))
        {
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "BUSY" });
            return;
        }

        var failureCode = "SESSION_CHECK_FAILED";
        try
        {
            var (_, session) = await ReadServiceSessionAsync();
            failureCode = "PERMISSION_DENIED";
            var requiredAction = pluginId == "collector" ? "collector_center_data" : "screen_cast_plugin";
            if (!ServiceConnectionPolicy.Allows(session, requiredAction))
                throw new InvalidOperationException("当前会话未登录或没有插件管理权限");

            failureCode = "DESKTOP_CONTROL_UNCONFIRMED";
            var origin = ResolveDesktopControlOrigin();
            var route = $"extension-plugins/{pluginId}/{mode}";
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, route));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            if (mode == "uninstall")
            {
                var removeLocalConfig = SanitizeBool(root, "removeLocalConfig");
                var bodyJson = JsonSerializer.Serialize(new { removeLocalConfig });
                request.Content = new StringContent(bodyJson, System.Text.Encoding.UTF8, "application/json");
            }
            using var response = await ExtensionPluginClient.SendAsync(request, _pipeCancellation.Token);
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
                _activeExtensionOperations[pluginId!] = operationId!;
                PostServiceResult(new { type = "extension_plugin_result", requestId, success = true, accepted = true, pluginId, operationId });
                return;
            }
            var serverCode = payload.TryGetProperty("code", out var codeEl) && codeEl.ValueKind == JsonValueKind.String
                ? codeEl.GetString() : null;
            var safeCode = SanitizeExtensionPluginCode(serverCode);
            try { AdminHostLog.Write($"[ExtensionPlugin] plugin={pluginId} mode={mode} result=rejected code={safeCode}"); } catch { }
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = safeCode });
        }
        catch (Exception error)
        {
            var httpStatus = error is HttpRequestException httpError && httpError.StatusCode.HasValue
                ? (int)httpError.StatusCode.Value : (int?)null;
            var code = httpStatus switch
            {
                401 => "AUTH_REQUIRED",
                403 => "PERMISSION_DENIED",
                _ => SanitizeExtensionPluginCode(failureCode)
            };
            try { AdminHostLog.Write($"[ExtensionPlugin] plugin={pluginId} mode={mode} result=error code={code}"); } catch { }
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code });
        }
        finally
        {
            _extensionPluginGate.Release();
        }
    }

    private async Task HandleExtensionPluginCatalogAsync(string requestId)
    {
        var failureCode = "SESSION_CHECK_FAILED";
        try
        {
            var (_, session) = await ReadServiceSessionAsync();
            failureCode = "PERMISSION_DENIED";
            if (!ServiceConnectionPolicy.Allows(session, "extension_plugins_read"))
                throw new InvalidOperationException("当前会话未登录或没有插件查看权限");

            failureCode = "DESKTOP_CONTROL_UNCONFIRMED";
            var origin = ResolveDesktopControlOrigin();
            using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(origin, "extension-plugins/catalog"));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            using var response = await ExtensionPluginClient.SendAsync(request, _pipeCancellation.Token);
            var body = await response.Content.ReadAsStringAsync(_pipeCancellation.Token);
            if (body.Length > 65536) throw new InvalidOperationException("桌面控制响应过大");
            using var document = JsonDocument.Parse(body);
            var payload = document.RootElement;
            if (!response.IsSuccessStatusCode
                || !payload.TryGetProperty("success", out var okEl) || okEl.ValueKind != JsonValueKind.True
                || !payload.TryGetProperty("plugins", out var listEl) || listEl.ValueKind != JsonValueKind.Array)
            {
                PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "PLUGIN_CATALOG_FAILED" });
                return;
            }
            var plugins = new List<object>();
            foreach (var item in listEl.EnumerateArray())
            {
                var id = item.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : null;
                if (!IsKnownExtensionPluginId(id)) continue;
                var rawState = SanitizeShortString(item, "packageState", 16);
                var packageState = rawState is "verified" or "invalid" or "missing" ? rawState : "missing";
                var rawKind = SanitizeShortString(item, "packageKind", 16);
                var packageKind = rawKind is "zip" or "directory" ? rawKind : "";
                plugins.Add(new
                {
                    id,
                    installed = SanitizeBool(item, "installed"),
                    running = SanitizeBool(item, "running"),
                    version = SanitizeShortString(item, "version", 48),
                    sizeBytes = SanitizeNonNegativeLong(item, "sizeBytes"),
                    installedAt = SanitizeShortString(item, "installedAt", 48),
                    sourceAvailable = SanitizeBool(item, "sourceAvailable"),
                    sourceSizeBytes = SanitizeNonNegativeLong(item, "sourceSizeBytes"),
                    sourceVersion = SanitizeShortString(item, "sourceVersion", 48),
                    packageState,
                    packageKind,
                    packageFileName = SanitizeShortString(item, "packageFileName", 80),
                    packageFileCount = SanitizeNonNegativeLong(item, "packageFileCount"),
                    packageError = SanitizeShortString(item, "packageError", 120),
                    requiresAdmin = SanitizeBool(item, "requiresAdmin")
                });
            }
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = true, plugins });
        }
        catch (Exception error)
        {
            var httpStatus = error is HttpRequestException httpError && httpError.StatusCode.HasValue
                ? (int)httpError.StatusCode.Value : (int?)null;
            var code = httpStatus switch
            {
                401 => "AUTH_REQUIRED",
                403 => "PERMISSION_DENIED",
                _ => SanitizeExtensionPluginCode(failureCode)
            };
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code });
        }
    }

    private async Task HandleExtensionPluginOpenFolderAsync(string requestId)
    {
        var failureCode = "SESSION_CHECK_FAILED";
        try
        {
            var (_, session) = await ReadServiceSessionAsync();
            failureCode = "PERMISSION_DENIED";
            if (!ServiceConnectionPolicy.Allows(session, "extension_plugins_read"))
                throw new InvalidOperationException("当前会话未登录或没有插件查看权限");

            failureCode = "DESKTOP_CONTROL_UNCONFIRMED";
            var origin = ResolveDesktopControlOrigin();
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, "extension-plugins/open-folder"));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            using var response = await ExtensionPluginClient.SendAsync(request, _pipeCancellation.Token);
            if (!response.IsSuccessStatusCode)
            {
                PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "PLUGIN_FOLDER_UNAVAILABLE" });
                return;
            }
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = true });
        }
        catch (Exception error)
        {
            var httpStatus = error is HttpRequestException httpError && httpError.StatusCode.HasValue
                ? (int)httpError.StatusCode.Value : (int?)null;
            var code = httpStatus switch
            {
                401 => "AUTH_REQUIRED",
                403 => "PERMISSION_DENIED",
                _ => SanitizeExtensionPluginCode(failureCode)
            };
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code });
        }
    }

    private async Task HandleExtensionPluginOperationControlAsync(string requestId, string pluginId, string mode, JsonElement root)
    {
        var operationId = root.TryGetProperty("operationId", out var opEl) && opEl.ValueKind == JsonValueKind.String
            ? opEl.GetString() : null;
        if (!ServiceConnectionPolicy.IsOperationId(operationId)
            || !_activeExtensionOperations.TryGetValue(pluginId, out var expectedId)
            || !string.Equals(operationId, expectedId, StringComparison.Ordinal))
        {
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "PLUGIN_OPERATION_NOT_FOUND" });
            return;
        }
        try
        {
            var origin = ResolveDesktopControlOrigin();
            var isStatus = mode == "status";
            var path = isStatus
                ? $"extension-plugins/{pluginId}/operations/{operationId}"
                : $"extension-plugins/{pluginId}/operations/{operationId}/{mode}";
            using var request = new HttpRequestMessage(isStatus ? HttpMethod.Get : HttpMethod.Post, new Uri(origin, path));
            request.Headers.TryAddWithoutValidation("x-desktop-control-token", _options.DesktopControlToken);
            using var response = await ExtensionPluginClient.SendAsync(request, _pipeCancellation.Token);
            var body = await response.Content.ReadAsStringAsync(_pipeCancellation.Token);
            if (body.Length > 65536) throw new InvalidOperationException("桌面控制响应过大");
            using var document = JsonDocument.Parse(body);
            var payload = document.RootElement;
            if (!response.IsSuccessStatusCode || !payload.TryGetProperty("success", out var okEl) || okEl.ValueKind != JsonValueKind.True)
            {
                var errCode = payload.TryGetProperty("code", out var cEl) && cEl.ValueKind == JsonValueKind.String ? cEl.GetString() : null;
                PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = SanitizeExtensionPluginCode(errCode) });
                return;
            }
            var action = SanitizeCollectorInstallAction(payload.TryGetProperty("action", out var aEl) && aEl.ValueKind == JsonValueKind.String ? aEl.GetString() : null);
            var state = SanitizeCollectorInstallState(payload.TryGetProperty("state", out var stEl) && stEl.ValueKind == JsonValueKind.String ? stEl.GetString() : null);
            var progress = payload.TryGetProperty("progress", out var pEl) && pEl.TryGetInt32(out var pVal)
                ? Math.Clamp(pVal, 0, 100) : 0;
            var stage = SanitizeExtensionPluginStage(payload.TryGetProperty("stage", out var sgEl) && sgEl.ValueKind == JsonValueKind.String ? sgEl.GetString() : null);
            var canPause = SanitizeBool(payload, "canPause");
            var canCancel = SanitizeBool(payload, "canCancel");
            var code = payload.TryGetProperty("code", out var cdEl) && cdEl.ValueKind == JsonValueKind.String
                ? SanitizeExtensionPluginCode(cdEl.GetString()) : null;
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = true, pluginId, action, state, progress, stage, canPause, canCancel, code });
        }
        catch
        {
            PostServiceResult(new { type = "extension_plugin_result", requestId, success = false, code = "DESKTOP_CONTROL_UNCONFIRMED" });
        }
    }
}
