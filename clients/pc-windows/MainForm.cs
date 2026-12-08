using System;
using System.Drawing;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace XiaocongCompanion;

internal sealed class WindowStateData
{
    public int X { get; set; } = -1;
    public int Y { get; set; } = -1;
    public int Width { get; set; } = 1120;
    public int Height { get; set; } = 760;
    public bool TopMost { get; set; }
    public bool Compact { get; set; }
}

internal sealed class MainForm : Form
{
    private const string HubUrl = "https://your-host.tailnet.ts.net/hub/";
    private static readonly string AppDataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "XiaocongCompanion");
    private static readonly string StateFile = Path.Combine(AppDataDir, "window.json");

    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill };
    private readonly NotifyIcon _tray;
    private readonly Icon _appIcon;
    private ToolStripMenuItem? _miTopMost;
    private ToolStripMenuItem? _miCompact;
    private WindowStateData _state = new();
    private bool _exiting;

    public MainForm()
    {
        _appIcon = AppIcon.CreateAppIcon();
        Icon = _appIcon;
        Text = "小丛";
        BackColor = Color.FromArgb(15, 18, 24);
        MinimumSize = new Size(380, 560);

        LoadWindowState();
        ApplyWindowState();

        Controls.Add(_webView);

        _tray = new NotifyIcon
        {
            Icon = _appIcon,
            Text = "小丛",
            Visible = true,
            ContextMenuStrip = BuildTrayMenu(),
        };
        _tray.DoubleClick += (_, _) => ToggleShowHide();

        Load += async (_, _) => await InitWebViewAsync();
        FormClosing += OnFormClosing;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeWin32.TryEnableDarkTitleBar(Handle);
        NativeWin32.RegisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_SHOW, NativeWin32.MOD_CONTROL | NativeWin32.MOD_ALT, (uint)Keys.X);
        NativeWin32.RegisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_TOPMOST, NativeWin32.MOD_CONTROL | NativeWin32.MOD_ALT, (uint)Keys.T);
        NativeWin32.RegisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_MASK, NativeWin32.MOD_CONTROL | NativeWin32.MOD_ALT, (uint)Keys.M);
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        NativeWin32.UnregisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_SHOW);
        NativeWin32.UnregisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_TOPMOST);
        NativeWin32.UnregisterHotKey(Handle, NativeWin32.HOTKEY_TOGGLE_MASK);
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == NativeWin32.WM_HOTKEY)
        {
            int id = m.WParam.ToInt32();
            if (id == NativeWin32.HOTKEY_TOGGLE_SHOW) ToggleShowHide();
            else if (id == NativeWin32.HOTKEY_TOGGLE_TOPMOST) ToggleTopMost();
            else if (id == NativeWin32.HOTKEY_TOGGLE_MASK) _ = TriggerClientScriptAsync("window.__XIAOCONG_CLIENT__?.toggleMask()", "已切换隐私黑屏");
        }
        base.WndProc(ref m);
    }

    private ContextMenuStrip BuildTrayMenu()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("显示 / 隐藏 (Ctrl+Alt+X)", null, (_, _) => ToggleShowHide());

        _miTopMost = new ToolStripMenuItem("窗口置顶 (Ctrl+Alt+T)") { Checked = _state.TopMost };
        _miTopMost.Click += (_, _) => ToggleTopMost();
        menu.Items.Add(_miTopMost);

        _miCompact = new ToolStripMenuItem("紧凑悬浮伴侣条") { Checked = _state.Compact };
        _miCompact.Click += (_, _) => ToggleCompact();
        menu.Items.Add(_miCompact);

        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("一键隐私黑屏 (Ctrl+Alt+M)", null, (_, _) => _ = TriggerClientScriptAsync("window.__XIAOCONG_CLIENT__?.toggleMask()", "已切换隐私黑屏"));
        menu.Items.Add("声音外放开关", null, (_, _) => _ = TriggerClientScriptAsync("window.__XIAOCONG_CLIENT__?.toggleSound()"));
        menu.Items.Add("重新加载", null, (_, _) => _webView.CoreWebView2?.Reload());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出", null, (_, _) =>
        {
            _exiting = true;
            SaveWindowState();
            _tray.Visible = false;
            Application.Exit();
        });
        return menu;
    }

    private async Task InitWebViewAsync()
    {
        try
        {
            string udf = Path.Combine(AppDataDir, "WebView2");
            Directory.CreateDirectory(udf);
            var env = await CoreWebView2Environment.CreateAsync(null, udf);
            await _webView.EnsureCoreWebView2Async(env);

            var core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.PermissionRequested += (_, args) =>
            {
                if (Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri) &&
                    string.Equals(uri.Host, "your-host.tailnet.ts.net", StringComparison.OrdinalIgnoreCase))
                {
                    if (args.PermissionKind == CoreWebView2PermissionKind.Microphone ||
                        args.PermissionKind == CoreWebView2PermissionKind.Camera ||
                        args.PermissionKind == CoreWebView2PermissionKind.Autoplay)
                    {
                        args.State = CoreWebView2PermissionState.Allow;
                        args.Handled = true;
                    }
                }
            };
            core.NavigationCompleted += (_, args) =>
            {
                if (!args.IsSuccess)
                {
                    string fallback = "<html><body style='background:#0f1218;color:#e6edf7;font-family:system-ui;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;gap:12px'>" +
                                      "<h3>暂未连上小丛的云端服务</h3>" +
                                      "<div style='color:#8b99b0;font-size:13px'>请确认 Tailscale 已开启并连接到内网</div>" +
                                      "<button onclick=\"location.href='" + HubUrl + "'\" style='background:#5da9ff;color:#071321;border:none;border-radius:8px;padding:8px 18px;font-weight:700;cursor:pointer'>立即重试</button>" +
                                      "</body></html>";
                    core.NavigateToString(fallback);
                }
            };
            core.Navigate(HubUrl);
        }
        catch (Exception ex)
        {
            MessageBox.Show($"初始化 WebView2 失败：{ex.Message}", "小丛", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private async Task TriggerClientScriptAsync(string script, string? tip = null)
    {
        try
        {
            if (_webView.CoreWebView2 != null)
            {
                await _webView.CoreWebView2.ExecuteScriptAsync(script);
                if (!string.IsNullOrEmpty(tip)) _tray.ShowBalloonTip(1500, "小丛", tip, ToolTipIcon.Info);
            }
        }
        catch { }
    }

    private void ToggleShowHide()
    {
        if (Visible && WindowState != FormWindowState.Minimized)
        {
            Hide();
        }
        else
        {
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            NativeWin32.SetForegroundWindow(Handle);
        }
    }

    private void ToggleTopMost()
    {
        _state.TopMost = !TopMost;
        TopMost = _state.TopMost;
        if (_miTopMost != null) _miTopMost.Checked = _state.TopMost;
        SaveWindowState();
    }

    private void ToggleCompact()
    {
        _state.Compact = !_state.Compact;
        if (_miCompact != null) _miCompact.Checked = _state.Compact;
        Size = _state.Compact ? new Size(420, 740) : new Size(1120, 760);
        SaveWindowState();
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveWindowState();
        if (!_exiting && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            _tray.ShowBalloonTip(1600, "小丛", "已最小化到系统托盘，语音在线中（Ctrl+Alt+X 呼出）", ToolTipIcon.Info);
        }
    }

    private void LoadWindowState()
    {
        try
        {
            if (File.Exists(StateFile))
            {
                var loaded = JsonSerializer.Deserialize<WindowStateData>(File.ReadAllText(StateFile));
                if (loaded != null) _state = loaded;
            }
        }
        catch { }
    }

    private void ApplyWindowState()
    {
        Width = Math.Clamp(_state.Width, 380, 2400);
        Height = Math.Clamp(_state.Height, 560, 1600);
        TopMost = _state.TopMost;
        if (_state.X >= 0 && _state.Y >= 0)
        {
            StartPosition = FormStartPosition.Manual;
            Location = new Point(_state.X, _state.Y);
        }
        else
        {
            StartPosition = FormStartPosition.CenterScreen;
        }
    }

    private void SaveWindowState()
    {
        try
        {
            if (WindowState == FormWindowState.Normal)
            {
                _state.X = Left;
                _state.Y = Top;
                _state.Width = Width;
                _state.Height = Height;
            }
            Directory.CreateDirectory(AppDataDir);
            File.WriteAllText(StateFile, JsonSerializer.Serialize(_state));
        }
        catch { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _tray.Dispose();
            _appIcon.Dispose();
        }
        base.Dispose(disposing);
    }
}
