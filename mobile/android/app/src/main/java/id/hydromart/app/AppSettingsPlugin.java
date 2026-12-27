package id.hydromart.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Opens this app's own page in the phone's Settings. After two "keep approximate" answers Android
 * never shows the location dialog again, and that page is the only way back to "Tepat". It is as
 * close as an app may get: Android keeps the permission screens behind it to itself.
 */
@CapacitorPlugin(name = "AppSettings")
public class AppSettingsPlugin extends Plugin {

    @PluginMethod
    public void open(PluginCall call) {
        Intent page = new Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", getContext().getPackageName(), null)
        );
        try {
            getActivity().startActivity(page);
            call.resolve();
        } catch (ActivityNotFoundException | SecurityException refused) {
            // Answered, never thrown: Capacitor turns an escaped exception into a crash.
            call.reject("this phone will not open the settings page for the app");
        }
    }
}
