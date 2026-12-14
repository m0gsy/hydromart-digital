package id.hydromart.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.SystemClock;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Whether the phone's recent position was fed by a fake-GPS app. Only Android knows: a fix from a
 * mock provider carries a flag the WebView never sees. Called right after a fix, so the newest
 * fixes on the phone are the ones just used.
 */
@CapacitorPlugin(name = "MockLocation")
public class MockLocationPlugin extends Plugin {

    private static final long RECENT_NANOS = 2L * 60 * 1_000_000_000L;

    @PluginMethod
    public void check(PluginCall call) {
        Context context = getContext();
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            call.reject("location permission not granted");
            return;
        }
        LocationManager manager = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        boolean mocked = false;
        for (String provider : manager.getAllProviders()) {
            try {
                Location last = manager.getLastKnownLocation(provider);
                if (last != null && SystemClock.elapsedRealtimeNanos() - last.getElapsedRealtimeNanos() < RECENT_NANOS) {
                    mocked |= Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? last.isMock() : last.isFromMockProvider();
                }
            } catch (SecurityException fineNotGranted) {
                // The GPS provider needs fine location; a coarse-only grant simply skips it.
            }
        }
        JSObject result = new JSObject();
        result.put("mocked", mocked);
        call.resolve(result);
    }
}
