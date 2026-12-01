package tw.twgasmasker.gearplanner;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;

import java.util.ArrayList;

/**
 * 導航中的前景服務：通知欄常駐「導航中」，讓手機關螢幕後不會把 App 停掉，並繼續用 GPS 記位置。
 * 螢幕關著（畫面暫停）時把定位點存在 BUF，亮螢幕時 MainActivity 一次交給網頁（window.__bgFixes）。
 */
public class NavTrackService extends Service implements LocationListener {
    static final String CH = "nav";
    static final int MAX = 30000;
    static final ArrayList<double[]> BUF = new ArrayList<>();
    static volatile boolean buffering = false;
    static volatile boolean running = false;

    private LocationManager lm;

    @Override
    public int onStartCommand(Intent in, int flags, int id) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            NotificationChannel c = new NotificationChannel(CH, "導航中", NotificationManager.IMPORTANCE_LOW);
            c.setShowBadge(false);
            nm.createNotificationChannel(c);
        }
        Intent open = new Intent(this, NavActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder nb = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        Notification n = nb.setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("導航中")
                .setContentText("關螢幕也會繼續記錄位置；關掉導航就會停止")
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            else startForeground(1, n);
        } catch (Exception e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (lm == null && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
            try {
                lm = (LocationManager) getSystemService(LOCATION_SERVICE);
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 2000, 0, this, Looper.getMainLooper());
            } catch (Exception e) { lm = null; }
        }
        running = true;
        return START_NOT_STICKY;
    }

    @Override
    public void onLocationChanged(Location l) {
        if (!buffering) return;
        double[] f = new double[]{
                l.getLatitude(), l.getLongitude(),
                l.hasAltitude() ? l.getAltitude() : Double.NaN,
                l.hasAccuracy() ? l.getAccuracy() : 30,
                l.hasSpeed() ? l.getSpeed() : Double.NaN,
                l.hasBearing() ? l.getBearing() : Double.NaN,
                l.getTime()};
        synchronized (BUF) { if (BUF.size() < MAX) BUF.add(f); }
    }

    /* 舊版 Android 這幾個不是預設方法，要寫出來 */
    @Override public void onStatusChanged(String p, int s, Bundle b) {}
    @Override public void onProviderEnabled(String p) {}
    @Override public void onProviderDisabled(String p) {}

    @Override
    public void onDestroy() {
        running = false;
        buffering = false;
        if (lm != null) { try { lm.removeUpdates(this); } catch (Exception e) { /* 已經停了 */ } lm = null; }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent i) { return null; }

    /** 取出關螢幕期間記的點，轉成網頁要的 JSON：[[緯,經,高|null,誤差,速度|null,方向|null,時間ms],…] */
    static String drainJson() {
        StringBuilder sb = new StringBuilder("[");
        synchronized (BUF) {
            for (int i = 0; i < BUF.size(); i++) {
                double[] f = BUF.get(i);
                if (i > 0) sb.append(',');
                sb.append('[');
                for (int k = 0; k < f.length; k++) {
                    if (k > 0) sb.append(',');
                    if (Double.isNaN(f[k])) sb.append("null");
                    else if (k == 6) sb.append((long) f[k]);
                    else sb.append(f[k]);
                }
                sb.append(']');
            }
            BUF.clear();
        }
        return sb.append(']').toString();
    }
}
