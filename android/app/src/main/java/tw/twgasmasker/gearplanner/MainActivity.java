package tw.twgasmasker.gearplanner;

/** 「負重規劃」桌面圖示（看不見的入口，依畫面方向設定開 PlanL／PlanP） */
public class MainActivity extends LaunchActivity {
    @Override protected Class<?> land() { return PlanL.class; }
    @Override protected Class<?> port() { return PlanP.class; }
}
