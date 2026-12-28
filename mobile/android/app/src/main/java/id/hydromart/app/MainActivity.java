package id.hydromart.app;

import android.Manifest;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.util.PermissionHelper;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

public class MainActivity extends BridgeActivity {

    /**
     * J1 — geolocation was dead on the customer build, on every Android below 12.
     *
     * Capacitor's own `BridgeWebChromeClient.onGeolocationPermissionsShowPrompt` asks for
     * `{ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION}` and treats anything short of BOTH as a
     * refusal. Its one escape hatch — "coarse alone is enough" — is guarded by
     * `SDK_INT >= S`, so it never runs on Android 11 and below.
     *
     * The customer binary used to strip `ACCESS_FINE_LOCATION` out of the merged manifest
     * (`build.gradle`; until 2026-11-20 the Play declaration said Approximate location).
     * A permission that is not declared is denied by the system instantly and WITHOUT a
     * dialog — so the aggregate is false, the SDK 31 escape hatch is closed, the callback is
     * invoked with `false`, and the WebView reports code 1. `lib/geo.ts` maps code 1 to
     * 'denied' and refuses to retry, correctly: a real refusal cannot be retried into a yes.
     * Here the refusal was manufactured by the manifest, not by the person holding the phone.
     *
     * Measured on an OPPO CPH2209, Android 11 (API 30), app 1.4.0: `dumpsys package` lists
     * only ACCESS_COARSE_LOCATION as requested, already `granted=true`, and tapping
     * "Gunakan lokasi saya" failed instantly with no permission dialog at all.
     *
     * The fix backports that escape hatch below Android 12, and asks only for the
     * permissions this binary actually DECLARES:
     *
     *  - customer build: both since 2026-11-20 (owner decision) — the delivery pin needs a
     *    precise fix, and the Play declaration is Precise location. Before that it declared
     *    coarse alone; this code asks for whatever the binary declares, so it did not change.
     *  - ops build: both, unchanged, so courier tracking keeps its precise fix. It also
     *    gains the Android 12+ case where the user picks "Approximate" in the dialog —
     *    coarse-only used to read as a refusal there too on this path.
     *
     * Fixing this in `geo.ts` is not possible: once the WebView has answered `false` for an
     * origin it keeps answering `false` without re-prompting, so a JS-side retry gets code 1
     * again. The gate is native, so the fix is native.
     */
    private static final class GeolocationWebChromeClient extends BridgeWebChromeClient {

        private final Bridge bridge;
        private final ActivityResultLauncher<String[]> request;
        /**
         * FLW-015 - every prompt waiting on the system dialog, in arrival order. This used to be
         * ONE slot (`pending` + `pendingOrigin`): a second prompt arriving before the person
         * answered overwrote the first, whose callback was then never invoked - the WebView's
         * first `getCurrentPosition` hung forever. All waiting prompts ask for the same
         * permissions, so one answer settles all of them.
         */
        private final ArrayDeque<Object[]> waiting = new ArrayDeque<>();

        GeolocationWebChromeClient(Bridge bridge) {
            super(bridge);
            this.bridge = bridge;
            // Must be registered while the activity is still CREATED — hence onCreate, not onStart.
            this.request = bridge.registerForActivityResult(
                new ActivityResultContracts.RequestMultiplePermissions(),
                (Map<String, Boolean> result) -> answer(result.containsValue(true))
            );
        }

        /** The subset of {coarse, fine} this binary declares. Never empty in either build. */
        private String[] declaredGeoPermissions() {
            List<String> declared = new ArrayList<>(2);
            for (String permission : new String[] {
                Manifest.permission.ACCESS_COARSE_LOCATION,
                Manifest.permission.ACCESS_FINE_LOCATION
            }) {
                if (PermissionHelper.hasDefinedPermission(bridge.getContext(), permission)) {
                    declared.add(permission);
                }
            }
            return declared.toArray(new String[0]);
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            String[] declared = declaredGeoPermissions();
            if (declared.length == 0) {
                callback.invoke(origin, false, false);
                return;
            }
            // Any one of them granted is a position — coarse is enough to pick a depot.
            for (String permission : declared) {
                if (PermissionHelper.hasPermissions(bridge.getContext(), new String[] { permission })) {
                    callback.invoke(origin, true, false);
                    return;
                }
            }
            boolean dialogOpen = !waiting.isEmpty();
            waiting.add(new Object[] { origin, callback });
            // One system dialog serves every prompt queued behind it.
            if (!dialogOpen) {
                request.launch(declared);
            }
        }

        private void answer(boolean granted) {
            // Take the whole queue first: invoking a callback can synchronously raise a new prompt,
            // which must start its own round rather than join (and be answered by) this one.
            List<Object[]> settled = new ArrayList<>(waiting);
            waiting.clear();
            for (Object[] entry : settled) {
                ((GeolocationPermissions.Callback) entry[1]).invoke((String) entry[0], granted, false);
            }
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MockLocationPlugin.class);
        registerPlugin(AppSettingsPlugin.class);
        registerPlugin(SessionVaultPlugin.class);
        registerPlugin(DeviceIntegrityPlugin.class);
        super.onCreate(savedInstanceState);
        bridge.getWebView().setWebChromeClient(new GeolocationWebChromeClient(bridge));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) setRecentsScreenshotEnabled(false);
    }

    /*
     * F-004 - the list of recent apps showed a picture of the last screen: a customer's address, a
     * signature, a payslip, on a depot phone people hand to each other. Android 13 has a switch for it
     * (onCreate above). Before that the only way is to forbid screenshots while the picture is taken,
     * as the app leaves the front; back at the front they work again, because support asks for them.
     */
    @Override
    public void onPause() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }
}
