package tw.twgasmasker.gearplanner;

/** 「導航」桌面圖示（看不見的入口，依畫面方向設定開 NavL／NavP） */
public class NavActivity extends LaunchActivity {
    @Override protected Class<?> land() { return NavL.class; }
    @Override protected Class<?> port() { return NavP.class; }
}
