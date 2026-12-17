package io.github.kire321.freeder;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // OTA: serve downloaded web bundles from app-private storage under
        // /_ota/ (see OtaWebViewClient). Everything else falls through to the
        // stock Capacitor asset loader.
        bridge.setWebViewClient(new OtaWebViewClient(bridge));
    }
}
