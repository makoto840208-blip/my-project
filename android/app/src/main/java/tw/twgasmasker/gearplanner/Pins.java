package tw.twgasmasker.gearplanner;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.drawable.Icon;
import android.os.Build;

import java.util.ArrayList;

/**
 * 桌面捷徑（「加到桌面」放的那兩個）：直接指到天生橫的（PlanL／NavL）或天生直的（PlanP／NavP）畫面，
 * 系統畫啟動畫面時就是對的方向。畫面方向設定或「跟上次一樣」的方向一改，就把捷徑改指（圖示留在原位）。
 */
final class Pins {
    private Pins() {}

    static boolean wantLand(SharedPreferences p) {
        String m = p.getString("oriMode", "last");
        if ("land".equals(m)) return true;
        if ("port".equals(m)) return false;
        int o = p.getInt("lastOri", ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
        return o == ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE || o == ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE || o == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
    }

    private static ShortcutInfo info(Context c, String id, boolean land) {
        boolean nav = "nav".equals(id);
        Class<?> t = nav ? (land ? NavL.class : NavP.class) : (land ? PlanL.class : PlanP.class);
        Intent i = new Intent(Intent.ACTION_MAIN).setClass(c, t);
        return new ShortcutInfo.Builder(c, id)
                .setShortLabel(nav ? "導航" : "負重規劃")
                .setIcon(Icon.createWithResource(c, nav ? R.mipmap.ic_launcher_nav : R.mipmap.ic_launcher))
                .setIntent(i)
                .build();
    }

    /** 跳出系統的「新增到主畫面」確認 */
    static boolean request(Context c, String id) {
        if (Build.VERSION.SDK_INT < 26) return false;
        try {
            ShortcutManager sm = c.getSystemService(ShortcutManager.class);
            if (sm == null || !sm.isRequestPinShortcutSupported()) return false;
            boolean land = wantLand(c.getSharedPreferences("gp", Context.MODE_PRIVATE));
            return sm.requestPinShortcut(info(c, id, land), null);
        } catch (Exception e) { return false; }
    }

    /** 依目前設定改指已經放在桌面的捷徑（沒放的會被系統忽略） */
    static void update(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            ShortcutManager sm = c.getSystemService(ShortcutManager.class);
            if (sm == null) return;
            boolean land = wantLand(c.getSharedPreferences("gp", Context.MODE_PRIVATE));
            ArrayList<ShortcutInfo> L = new ArrayList<>();
            L.add(info(c, "plan", land));
            L.add(info(c, "nav", land));
            sm.updateShortcuts(L);
        } catch (Exception e) { /* 改不了就算了，下次再試 */ }
    }
}
