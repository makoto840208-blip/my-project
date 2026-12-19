package tw.twgasmasker.gearplanner;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.ContentValues;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.os.Handler;
import android.os.Looper;
import android.view.KeyEvent;
import android.view.OrientationEventListener;
import android.view.Surface;
import android.view.View;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * 負重規劃師 Android 外殼：全螢幕 WebView 載入線上版，並在黑屏時攔截音量鍵。
 * ＋／－ 各有短按、長按，送給網頁 window.__vol(up|down, short|long)，做什麼由網頁設定決定；＋－同按 3 秒＝SOS。
 * 只有網頁說「黑屏中」（AndroidBridge.volCapture(true)）才攔截，平常音量鍵照常調音量。
 */
public abstract class WebActivity extends Activity {
    static final String HOST = "square-mode-1f4a.makoto840208.workers.dev";
    static final String BASE = "https://" + HOST + "/";
    static final int REQ_FILE = 11, REQ_PERM = 12;
    static final long LONG_MS = 650, SOS_MS = 3000;

    private WebView web;
    private ValueCallback<Uri[]> fileCb;
    private GeolocationPermissions.Callback geoCb;
    private String geoOrigin;
    private PermissionRequest camReq;
    private final Handler h = new Handler(Looper.getMainLooper());

    /* 音量鍵狀態 */
    private volatile boolean volCap = false;
    private boolean upDown = false, dnDown = false, upLong = false, dnLong = false, combo = false, sosFired = false;
    private final Runnable upLongR = new Runnable() {
        @Override public void run() {
            if (upDown && !combo) { upLong = true; js("up", "long"); }
        }
    };
    private final Runnable dnLongR = new Runnable() {
        @Override public void run() {
            if (dnDown && !combo) { dnLong = true; js("down", "long"); }
        }
    };
    private final Runnable sosR = new Runnable() {
        @Override public void run() {
            if (upDown && dnDown) { sosFired = true; js("both", "sos"); }
        }
    };

    /* 導航中：背景定位服務、鎖定畫面直接顯示；畫面方向（整個 App）：land＝固定橫、port＝固定直、last＝跟上次一樣 */
    private boolean navOn = false, wantTrack = false;
    private String oriMode = "last";
    private SharedPreferences prefs;
    private int fixedOri = -1, pendOri = -1;
    private long pendSince = 0;
    static final long ROT_MS = 1000;
    private OrientationEventListener oriL;

    /** 一開始載入哪一頁（導航那兩個會覆寫成 nav.html） */
    protected String startPath() {
        return "index.html";
    }

    /* 同一頁只留一個（設定從橫改直後，下次開的是另一個天生方向的畫面，舊的收掉） */
    private static final java.util.HashMap<String, java.lang.ref.WeakReference<WebActivity>> LIVE = new java.util.HashMap<>();

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        java.lang.ref.WeakReference<WebActivity> old = LIVE.get(startPath());
        WebActivity o = old == null ? null : old.get();
        if (o != null && o != this && o.getClass() != getClass() && !o.isFinishing()) o.finish();
        LIVE.put(startPath(), new java.lang.ref.WeakReference<WebActivity>(this));
        getWindow().setBackgroundDrawable(new ColorDrawable(0xFF11150F));
        web = new WebView(this);
        web.setBackgroundColor(0xFF11150F);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                String sch = u.getScheme() == null ? "" : u.getScheme();
                if ((sch.equals("https") || sch.equals("http")) && HOST.equals(u.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception e) { /* 沒有可開的 App */ }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    cb.invoke(origin, true, false);
                } else {
                    geoCb = cb; geoOrigin = origin;
                    requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_PERM);
                }
            }

            @Override
            public void onPermissionRequest(final PermissionRequest req) {
                boolean video = false;
                for (String r : req.getResources()) if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) video = true;
                if (!video) { req.deny(); return; }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    req.grant(req.getResources());
                } else {
                    camReq = req;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                try {
                    startActivityForResult(p.createIntent(), REQ_FILE);
                } catch (Exception e) {
                    fileCb = null;
                    return false;
                }
                return true;
            }
        });
        String url = BASE + startPath();
        Intent in = getIntent();
        if (in != null && in.getData() != null && HOST.equals(in.getData().getHost())) url = in.getData().toString();
        if (b == null) web.loadUrl(url); else web.restoreState(b);
        oriL = new OrientationEventListener(this) {
            @Override public void onOrientationChanged(int deg) { oriSensor(deg); }
        };
        prefs = getSharedPreferences("gp", MODE_PRIVATE);
        oriMode = prefs.getString("oriMode", "last");
        oriApply();
        Pins.update(this);
    }

    @Override
    protected void onSaveInstanceState(Bundle o) {
        super.onSaveInstanceState(o);
        web.saveState(o);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_FILE && fileCb != null) {
            fileCb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res, data));
            fileCb = null;
        } else super.onActivityResult(req, res, data);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        if (req != REQ_PERM) return; /* 通知權限：給不給都照常 */
        boolean ok = grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED;
        if (geoCb != null) { geoCb.invoke(geoOrigin, ok, false); geoCb = null; }
        if (wantTrack && navOn) startTrack();
        if (camReq != null) { if (ok) camReq.grant(camReq.getResources()); else camReq.deny(); camReq = null; }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else finish();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        if (navOn) {
            NavTrackService.buffering = false;
            final String fx = NavTrackService.drainJson();
            if (fx.length() > 2) web.evaluateJavascript("window.__bgFixes&&window.__bgFixes(" + fx + ")", null);
        }
        oriApply();
    }

    @Override
    protected void onPause() {
        super.onPause();
        web.onPause();
        oriL.disable(); /* 橫直維持關螢幕前的樣子，亮螢幕不會跳回直的 */
        if (navOn) {
            synchronized (NavTrackService.BUF) { NavTrackService.BUF.clear(); }
            NavTrackService.buffering = true;
        }
    }

    @Override
    protected void onDestroy() {
        h.removeCallbacksAndMessages(null);
        if (navOn) navMode(false);
        web.destroy();
        super.onDestroy();
    }

    /* ---- 音量鍵 ---- */
    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        int k = e.getKeyCode();
        if (volCap && (k == KeyEvent.KEYCODE_VOLUME_UP || k == KeyEvent.KEYCODE_VOLUME_DOWN)) {
            if (e.getAction() == KeyEvent.ACTION_DOWN) { if (e.getRepeatCount() == 0) volDown(k); }
            else if (e.getAction() == KeyEvent.ACTION_UP) volUp(k);
            return true; /* 黑屏中不調音量 */
        }
        return super.dispatchKeyEvent(e);
    }

    private void volDown(int k) {
        if (k == KeyEvent.KEYCODE_VOLUME_UP) upDown = true; else dnDown = true;
        if (upDown && dnDown) {
            combo = true; sosFired = false;
            h.removeCallbacks(upLongR);
            h.removeCallbacks(dnLongR);
            h.removeCallbacks(sosR);
            h.postDelayed(sosR, SOS_MS);
        } else if (k == KeyEvent.KEYCODE_VOLUME_UP) {
            upLong = false;
            h.postDelayed(upLongR, LONG_MS);
        } else {
            dnLong = false;
            h.postDelayed(dnLongR, LONG_MS);
        }
    }

    private void volUp(int k) {
        boolean wasUp = k == KeyEvent.KEYCODE_VOLUME_UP;
        if (wasUp) upDown = false; else dnDown = false;
        h.removeCallbacks(sosR);
        if (!combo && wasUp) {
            h.removeCallbacks(upLongR);
            if (!upLong) js("up", "short");
        }
        if (!combo && !wasUp) {
            h.removeCallbacks(dnLongR);
            if (!dnLong) js("down", "short");
        }
        if (!upDown && !dnDown) { combo = false; sosFired = false; upLong = false; dnLong = false; }
    }

    private void js(final String key, final String kind) {
        h.post(new Runnable() {
            @Override public void run() {
                if (web != null) web.evaluateJavascript("window.__vol&&window.__vol('" + key + "','" + kind + "')", null);
            }
        });
    }

    /* ---- 導航模式：背景定位、鎖定畫面顯示、橫直鎖定 ---- */
    private void navMode(boolean on) {
        if (on == navOn) return;
        navOn = on;
        if (on) {
            showLocked(true);
            startTrack();
        } else {
            showLocked(false);
            wantTrack = false;
            NavTrackService.buffering = false;
            try { stopService(new Intent(this, NavTrackService.class)); } catch (Exception e) { /* 沒在跑 */ }
        }
    }

    private void startTrack() {
        wantTrack = true;
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return; /* 網頁要定位權限時會再叫一次 */
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_PERM + 1);
        }
        try {
            Intent i = new Intent(this, NavTrackService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            wantTrack = false;
        } catch (Exception e) { /* 系統不准就算了，照舊只在亮螢幕時定位 */ }
    }

    /** 按電源鍵亮螢幕直接回到導航，不用先解鎖（要用其他 App 才需要解鎖） */
    private void showLocked(boolean on) {
        if (Build.VERSION.SDK_INT >= 27) setShowWhenLocked(on);
        else if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED);
    }

    private int curOri() {
        int r = getWindowManager().getDefaultDisplay().getRotation();
        if (r == Surface.ROTATION_90) return ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE;
        if (r == Surface.ROTATION_270) return ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE;
        if (r == Surface.ROTATION_180) return ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT;
        return ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
    }

    /** 套用畫面方向設定（開 App、回到前景、改設定時） */
    private void oriApply() {
        pendOri = -1;
        if ("land".equals(oriMode)) { oriL.disable(); setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE); return; }
        if ("port".equals(oriMode)) { oriL.disable(); setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT); return; }
        int saved = prefs.getInt("lastOri", -1); /* 兩個圖示（規劃／導航）共用同一個記錄 */
        if (saved >= 0) fixedOri = saved; else if (fixedOri < 0) fixedOri = curOri();
        setRequestedOrientation(fixedOri);
        if (oriL.canDetectOrientation()) oriL.enable();
    }

    /** 「跟上次一樣」：自己判斷橫直，手機確實轉到另一個方向、拿穩 1 秒才轉，平放或晃動不轉；轉了就記起來 */
    private void oriSensor(int deg) {
        if (!"last".equals(oriMode) || deg == OrientationEventListener.ORIENTATION_UNKNOWN) { pendOri = -1; return; }
        int t;
        if (deg <= 30 || deg >= 330) t = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
        else if (deg >= 60 && deg <= 120) t = ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE;
        else if (deg >= 240 && deg <= 300) t = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE;
        else { pendOri = -1; return; }
        if (t == fixedOri) { pendOri = -1; return; }
        long now = System.currentTimeMillis();
        if (t != pendOri) { pendOri = t; pendSince = now; return; }
        if (now - pendSince >= ROT_MS) { fixedOri = t; pendOri = -1; setRequestedOrientation(t); prefs.edit().putInt("lastOri", t).apply(); Pins.update(this); }
    }

    private void keepOn(boolean on) {
        navMode(on);
        if (on) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    /** 網頁呼叫的橋接（window.AndroidBridge） */
    private class Bridge {
        @JavascriptInterface
        public void volCapture(boolean on) {
            volCap = on;
            if (!on) { upDown = dnDown = upLong = dnLong = combo = sosFired = false; h.removeCallbacks(upLongR); h.removeCallbacks(dnLongR); h.removeCallbacks(sosR); }
        }

        @JavascriptInterface
        public void keepOn(final boolean on) {
            h.post(new Runnable() { @Override public void run() { WebActivity.this.keepOn(on); } });
        }

        @JavascriptInterface
        public void setOri(final String m) {
            if (!"land".equals(m) && !"port".equals(m) && !"last".equals(m)) return;
            h.post(new Runnable() { @Override public void run() {
                if (m.equals(oriMode)) return;
                oriMode = m;
                prefs.edit().putString("oriMode", m).apply();
                if ("last".equals(m)) { fixedOri = curOri(); prefs.edit().putInt("lastOri", fixedOri).apply(); }
                oriApply();
                Pins.update(WebActivity.this);
            } });
        }

        @JavascriptInterface
        public boolean canPin() {
            return Build.VERSION.SDK_INT >= 26;
        }

        @JavascriptInterface
        public void pinShortcut(final String id) {
            if (!"nav".equals(id) && !"plan".equals(id)) return;
            h.post(new Runnable() { @Override public void run() { Pins.request(WebActivity.this, id); } });
        }

        /** 網頁的匯出（GPX、備份、照片）：WebView 不支援 blob 下載，改由這裡存進「下載」資料夾。回傳存放位置，失敗回空字串 */
        @JavascriptInterface
        public String saveFile(String name, String mime, String b64) {
            try {
                byte[] data = Base64.decode(b64, Base64.DEFAULT);
                String fn = name.replaceAll("[\\\\/:*?\"<>|]", "_");
                /* 系統不認得的類型（如 gpx）用 octet-stream，免得被改副檔名 */
                String mt = (mime == null || mime.isEmpty() || mime.contains("gpx")) ? "application/octet-stream" : mime;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, fn);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mt);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri u = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (u == null) return "";
                    java.io.OutputStream o = getContentResolver().openOutputStream(u);
                    if (o == null) return "";
                    try { o.write(data); } finally { o.close(); }
                    return "下載";
                }
                /* Android 9 以下：存在 App 自己的下載資料夾（不用權限） */
                java.io.File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) return "";
                dir.mkdirs();
                java.io.FileOutputStream o = new java.io.FileOutputStream(new java.io.File(dir, fn));
                try { o.write(data); } finally { o.close(); }
                return dir.getAbsolutePath();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String version() {
            return "android-116";
        }
    }
}
