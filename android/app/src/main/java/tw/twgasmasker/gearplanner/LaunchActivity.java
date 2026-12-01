package tw.twgasmasker.gearplanner;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.os.Bundle;

/**
 * 桌面圖示先開這個（看不見、不到一瞬間）：讀畫面方向設定，直接開「天生橫的」或「天生直的」畫面，
 * 系統畫第一個畫面時就是對的方向，不會先直再轉。
 */
public abstract class LaunchActivity extends Activity {
    protected abstract Class<?> land();
    protected abstract Class<?> port();

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        SharedPreferences p = getSharedPreferences("gp", MODE_PRIVATE);
        String m = p.getString("oriMode", "last");
        boolean L;
        if ("land".equals(m)) L = true;
        else if ("port".equals(m)) L = false;
        else {
            int o = p.getInt("lastOri", ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            L = o == ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE || o == ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE || o == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        }
        Intent i = new Intent(this, L ? land() : port());
        Intent in = getIntent();
        if (in != null && in.getData() != null) i.setData(in.getData());
        startActivity(i);
        finish();
        overridePendingTransition(0, 0);
    }
}
