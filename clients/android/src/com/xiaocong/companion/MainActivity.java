package com.xiaocong.companion;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final String HUB_URL = "https://your-host.tailnet.ts.net/hub/";
    private static final String ALLOWED_HOST = "your-host.tailnet.ts.net";
    private static final int REQ_RECORD_AUDIO = 2001;
    private static final int REQ_POST_NOTIF = 2002;
    private static final int REQ_SCREEN_CAPTURE = 2003;

    private WebView webView;
    private long lastBackAt = 0L;

    public final class AndroidBridge {
        @JavascriptInterface
        public void startScreenShare() {
            runOnUiThread(() -> requestScreenShareFlow());
        }

        @JavascriptInterface
        public void stopScreenShare() {
            runOnUiThread(() -> {
                Intent i = new Intent(MainActivity.this, ScreenShareService.class);
                i.setAction(ScreenShareService.ACTION_STOP);
                startService(i);
            });
        }

        @JavascriptInterface
        public boolean isScreenSharing() {
            return ScreenShareService.isRunning();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF0F1218);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        }

        ScreenShareService.setListener(new ScreenShareService.FrameListener() {
            @Override
            public void onFrame(String base64Jpeg, int width, int height, double changeScore) {
                runOnUiThread(() -> {
                    if (webView == null) return;
                    String js = "window.__XIAOCONG_CLIENT__?.pushNativeFrame("
                            + JSONObject.quote(base64Jpeg) + "," + width + "," + height + "," + changeScore + ")";
                    webView.evaluateJavascript(js, null);
                });
            }

            @Override
            public void onStateChanged(boolean active, String message) {
                runOnUiThread(() -> {
                    if (webView == null) return;
                    String js = "window.__XIAOCONG_CLIENT__?.onNativeShareState("
                            + active + "," + JSONObject.quote(message) + ")";
                    webView.evaluateJavascript(js, null);
                });
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                Uri origin = request.getOrigin();
                if (origin != null && ALLOWED_HOST.equalsIgnoreCase(origin.getHost())) {
                    runOnUiThread(() -> request.grant(request.getResources()));
                } else {
                    runOnUiThread(request::deny);
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    String html = "<html><body style='background:#0f1218;color:#e6edf7;font-family:sans-serif;"
                            + "display:flex;flex-direction:column;align-items:center;justify-content:center;"
                            + "height:100vh;margin:0;padding:24px;text-align:center;gap:14px'>"
                            + "<h3 style='margin:0'>暂未连上小丛</h3>"
                            + "<div style='color:#8b99b0;font-size:14px'>请确认手机上的 Tailscale 已打开并连接</div>"
                            + "<button onclick=\"location.href='" + HUB_URL + "'\" style='background:#5da9ff;color:#071321;"
                            + "border:none;border-radius:10px;padding:12px 24px;font-weight:700;font-size:15px'>重新连接</button>"
                            + "</body></html>";
                    view.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
                }
            }
        });

        webView.loadUrl(HUB_URL);
    }

    private void requestScreenShareFlow() {
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIF);
        }
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_SCREEN_CAPTURE);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SCREEN_CAPTURE) {
            if (resultCode == RESULT_OK && data != null) {
                Intent svc = new Intent(this, ScreenShareService.class);
                svc.setAction(ScreenShareService.ACTION_START);
                svc.putExtra(ScreenShareService.EXTRA_RESULT_CODE, resultCode);
                svc.putExtra(ScreenShareService.EXTRA_DATA, data);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(svc);
                } else {
                    startService(svc);
                }
            } else {
                Toast.makeText(this, "已取消屏幕共享", Toast.LENGTH_SHORT).show();
            }
        }
    }

    @Override
    public void onBackPressed() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 1800) {
            super.onBackPressed();
        } else {
            lastBackAt = now;
            Toast.makeText(this, "再按一次退出小丛", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onDestroy() {
        ScreenShareService.setListener(null);
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
