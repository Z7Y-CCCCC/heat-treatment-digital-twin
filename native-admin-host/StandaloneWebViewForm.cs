using System.IO.Pipes;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace HeatTreatmentAdminHost;

internal sealed record StandaloneWindowOptions(
    string Url,
    string Title,
    string WindowKey,
    int Width,
    int Height,
    string? UserDataFolder,
    string? FixedRuntimeFolder
)
{
    public string PipeName => $"HeatTreatmentStandalone_{WindowKey}";
    public string MutexName => $"Local\\HeatTreatmentStandalone_{WindowKey}";

    public static bool TryParse(string[] args, out StandaloneWindowOptions? parsed)
    {
        parsed = null;
        var isStandalone = args.Any(arg => string.Equals(arg, "--standalone-window", StringComparison.OrdinalIgnoreCase));
        if (!isStandalone) return false;

        string url = string.Empty;
        string title = "部署与连接";
        string windowKey = "deployment";
        int width = 760;
        int height = 850;
        string? userData = null;
        string? fixedRuntime = null;

        for (var i = 0; i < args.Length; i += 1)
        {
            var key = args[i].ToLowerInvariant();
            var val = i + 1 < args.Length ? args[i + 1] : string.Empty;
            switch (key)
            {
                case "--url": url = val; i += 1; break;
                case "--title": if (!string.IsNullOrWhiteSpace(val)) title = val; i += 1; break;
                case "--window-key": if (!string.IsNullOrWhiteSpace(val)) windowKey = val; i += 1; break;
                case "--width": if (int.TryParse(val, out var w) && w >= 480) width = w; i += 1; break;
                case "--height": if (int.TryParse(val, out var h) && h >= 480) height = h; i += 1; break;
                case "--user-data": userData = val; i += 1; break;
                case "--fixed-runtime": fixedRuntime = val; i += 1; break;
            }
        }

        if (string.IsNullOrWhiteSpace(url)) return false;
        parsed = new StandaloneWindowOptions(url, title, windowKey, width, height, userData, fixedRuntime);
        return true;
    }
}

internal sealed class StandaloneWebViewForm : Form
{
    private readonly StandaloneWindowOptions _options;
    private readonly WebView2 _webView = new();
    private readonly CancellationTokenSource _pipeCts = new();
    private bool _closing;

    public StandaloneWebViewForm(StandaloneWindowOptions options)
    {
        _options = options;
        Text = options.Title;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        BackColor = Color.FromArgb(244, 244, 246);
        MinimumSize = new Size(700, 720);
        ClientSize = new Size(options.Width, options.Height);

        _webView.Dock = DockStyle.Fill;
        _webView.DefaultBackgroundColor = Color.FromArgb(244, 244, 246);
        Controls.Add(_webView);

        Shown += async (_, _) =>
        {
            _ = ListenPipeAsync(_pipeCts.Token);
            await InitializeWebViewAsync();
        };
        FormClosing += (_, _) =>
        {
            _closing = true;
            _pipeCts.Cancel();
        };
    }

    private async Task InitializeWebViewAsync()
    {
        try
        {
            var userData = string.IsNullOrWhiteSpace(_options.UserDataFolder)
                ? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "heat-treatment-digital-twin-desktop",
                    "webview2-dialog"
                )
                : _options.UserDataFolder;
            Directory.CreateDirectory(userData);
            var fixedRuntime = !string.IsNullOrWhiteSpace(_options.FixedRuntimeFolder) && Directory.Exists(_options.FixedRuntimeFolder)
                ? _options.FixedRuntimeFolder
                : null;
            var env = await CoreWebView2Environment.CreateAsync(fixedRuntime, userData);
            if (_closing || IsDisposed) return;
            await _webView.EnsureCoreWebView2Async(env);
            if (_closing || IsDisposed) return;
            _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
            _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
            _webView.CoreWebView2.NewWindowRequested += (_, args) => args.Handled = true;
            _webView.CoreWebView2.NavigationStarting += (_, args) =>
            {
                if (!WebContentPolicy.IsSameOrigin(args.Uri, _options.Url)) args.Cancel = true;
            };
            _webView.CoreWebView2.Navigate(_options.Url);
        }
        catch (Exception ex)
        {
            AdminHostLog.Write($"独立窗口 WebView2 初始化失败: {ex}");
            MessageBox.Show(this, $"无法打开“{_options.Title}”窗口：{ex.Message}", _options.Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private async Task ListenPipeAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                using var server = new NamedPipeServerStream(_options.PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                await server.WaitForConnectionAsync(token);
                using var reader = new StreamReader(server, Encoding.UTF8);
                var command = await reader.ReadLineAsync(token);
                if (string.Equals(command, "focus", StringComparison.OrdinalIgnoreCase) && !IsDisposed)
                {
                    BeginInvoke(() =>
                    {
                        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                        Activate();
                        TopMost = true;
                        TopMost = false;
                    });
                }
                else if (string.Equals(command, "close", StringComparison.OrdinalIgnoreCase) && !IsDisposed)
                {
                    BeginInvoke(Close);
                    break;
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch
            {
                await Task.Delay(200, token).ConfigureAwait(false);
            }
        }
    }
}
