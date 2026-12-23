package app.perch.android;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;

import androidx.annotation.RequiresApi;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

/**
 * The whole Android app: one screen holding the Perch phone page.
 *
 * The page (assets/www/mobile.html, built from src/ui) does the pairing, the encryption and
 * the remote control. This shell gives it a place to run, keeps it clear of the system bars
 * and the keyboard, and offers three small services through window.PerchNative.
 */
public final class MainActivity extends Activity {
    // Local files are served under this reserved host, so the page gets a normal https
    // origin without any server. Nothing is fetched from the network for the page itself.
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START = "https://" + HOST + "/assets/www/mobile.html";

    private static final String ASK_PAGE_ABOUT_BACK =
            "(function(){try{return !!(window.perchBack&&window.perchBack())}catch(e){return false}})()";

    private FrameLayout root;
    private WebView web;
    private boolean inSession;
    private Fan fan; // the ports a session writes from to a desk's swept door
    private boolean gone;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Draw behind the system bars and pad the page ourselves, so the keyboard and the
        // bars never cover it.
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams attributes = getWindow().getAttributes();
            attributes.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(attributes);
        }

        root = new FrameLayout(this);
        web = new WebView(this) {
            // With the on-screen keyboard open, Android uses Esc from a plugged-in keyboard to
            // close it. During a session Esc belongs to the desk, so it goes to the page first.
            @Override
            public boolean dispatchKeyEventPreIme(KeyEvent event) {
                if (inSession && event.getKeyCode() == KeyEvent.KEYCODE_ESCAPE) return dispatchKeyEvent(event);
                return super.dispatchKeyEventPreIme(event);
            }
        };
        web.setBackgroundColor(Color.TRANSPARENT);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets keyboard = insets.getInsets(WindowInsetsCompat.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            return WindowInsetsCompat.CONSUMED;
        });

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true); // remembered desks live in the app's private storage
        settings.setMediaPlaybackRequiresUserGesture(false); // the desk's picture starts by itself
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);
        settings.setTextZoom(100);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        final WebViewAssetLoader assets = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assets.shouldInterceptRequest(request.getUrl());
            }

            // The page never leaves the app's own files.
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !HOST.equals(request.getUrl().getHost());
            }
        });
        web.addJavascriptInterface(new Bridge(), "PerchNative");

        if (Build.VERSION.SDK_INT >= 33) {
            Back33.register(this, this::handleBack);
        }

        applyChrome();
        web.loadUrl(START);
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        if (inSession) {
            applyChrome(); // the bars come back after leaving the app; hide them again
        }
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        gone = true;
        closeFan();
        root.removeView(web);
        web.destroy();
        super.onDestroy();
    }

    /** Before Android 13 the back button arrives here; from 13 on it arrives through Back33. */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack();
    }

    /** The page decides what back means while a session is open; otherwise leave the app. */
    private void handleBack() {
        web.evaluateJavascript(ASK_PAGE_ABOUT_BACK, handled -> {
            if (!"true".equals(handled)) {
                moveTaskToBack(true);
            }
        });
    }

    /** Colours and system bars: the pale ground with dark icons; a session hides the bars. */
    private void applyChrome() {
        root.setBackgroundColor(getColor(R.color.paper));

        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), root);
        bars.setAppearanceLightStatusBars(true);
        bars.setAppearanceLightNavigationBars(true);
        if (inSession) {
            bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            bars.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            bars.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    private synchronized void closeFan() {
        if (fan != null) {
            fan.close();
            fan = null;
        }
    }

    /** The fan's answer for the page: window.perchFan({ok, address, port}). */
    private void tellFan(boolean ok, String address, int port) {
        final String json = "{\"ok\":" + ok + ",\"address\":\"" + address.replaceAll("[^0-9.]", "") + "\",\"port\":" + port + "}";
        runOnUiThread(() -> {
            if (!gone) {
                web.evaluateJavascript("window.perchFan&&window.perchFan(" + json + ")", null);
            }
        });
    }

    /** What NetCheck measured, for the page: window.perchNet(rows). Digits, dots and brackets only. */
    private void tellNet(String json) {
        final String rows = json != null && json.matches("[0-9\\[\\],.\"nul]{2,600}") ? json : "null";
        runOnUiThread(() -> {
            if (!gone) {
                web.evaluateJavascript("window.perchNet&&window.perchNet(" + rows + ")", null);
            }
        });
    }

    /** What the page can ask of the phone. Called on a background thread by the WebView. */
    private final class Bridge {
        /**
         * What this phone's network does with the ports it writes from (see NetCheck).
         * servers: "host:port" each, comma separated.
         */
        @JavascriptInterface
        public void netCheck(String servers) {
            String[] list = servers == null || servers.isEmpty() ? new String[0] : servers.split(",");
            if (!NetCheck.start(list, 3, MainActivity.this::tellNet)) {
                tellNet("null");
            }
        }

        /**
         * A desk has opened its door for many ports of this phone's address: write to the door
         * from many ports at once (see Fan). inner: the page's own ports, comma separated.
         */
        @JavascriptInterface
        public void fanOpen(String ip, int port, String token, int count, String inner) {
            byte[] key;
            try {
                key = Base64.decode(token == null ? "" : token, Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                key = new byte[0];
            }
            String[] parts = inner == null || inner.isEmpty() ? new String[0] : inner.split(",");
            int[] ports = new int[parts.length];
            for (int i = 0; i < parts.length; i++) {
                try {
                    ports[i] = Integer.parseInt(parts[i].trim());
                } catch (NumberFormatException e) {
                    ports[i] = 0;
                }
            }
            Fan opened;
            synchronized (MainActivity.this) {
                closeFan();
                opened = Fan.open(ip, port, key, count, ports, MainActivity.this::tellFan);
                fan = opened;
            }
            if (opened == null) {
                tellFan(false, "", 0);
            }
        }

        /** The session is over, or took another way. */
        @JavascriptInterface
        public void fanClose() {
            closeFan();
        }

        /** The name the desk shows for this visitor, for example "Pixel 8". */
        @JavascriptInterface
        public String deviceName() {
            String name = null;
            try {
                name = Settings.Global.getString(getContentResolver(), Settings.Global.DEVICE_NAME);
            } catch (RuntimeException ignored) {
                // some phones do not let apps read it; the model name is good enough
            }
            if (name == null || name.trim().isEmpty()) {
                name = Build.MODEL;
            }
            return name == null ? "Phone" : name.trim();
        }

        /**
         * This phone's own addresses on the networks it is joined to, comma separated. A desk on
         * the same network needs them when the browser hides them behind a made-up name.
         */
        @JavascriptInterface
        public String localAddresses() {
            StringBuilder out = new StringBuilder();
            try {
                for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                    if (!nic.isUp() || nic.isLoopback()) {
                        continue;
                    }
                    for (InetAddress address : Collections.list(nic.getInetAddresses())) {
                        if (address instanceof Inet4Address && address.isSiteLocalAddress()) {
                            if (out.length() > 0) {
                                out.append(',');
                            }
                            out.append(address.getHostAddress());
                        }
                    }
                }
            } catch (Exception ignored) {
                // no list is fine: the page then offers only what the browser found itself
            }
            return out.toString();
        }

        /** Keep the screen on while a desk is shown. */
        @JavascriptInterface
        public void keepAwake(final boolean on) {
            runOnUiThread(() -> {
                if (on) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        /** Hide the system bars while a desk is shown, so its screen gets the whole display. */
        @JavascriptInterface
        public void immersive(final boolean on) {
            runOnUiThread(() -> {
                inSession = on;
                applyChrome();
            });
        }
    }

    /** Android 13 and later deliver the back gesture through a dispatcher. */
    @RequiresApi(33)
    private static final class Back33 {
        static void register(Activity activity, Runnable onBack) {
            activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, onBack::run);
        }
    }
}
