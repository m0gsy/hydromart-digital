package id.hydromart.app;

import android.annotation.SuppressLint;
import android.content.res.Resources;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.play.core.integrity.IntegrityManagerFactory;
import com.google.android.play.core.integrity.StandardIntegrityException;
import com.google.android.play.core.integrity.StandardIntegrityManager.PrepareIntegrityTokenRequest;
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityToken;
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityTokenProvider;
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityTokenRequest;
import com.google.android.play.core.integrity.model.StandardIntegrityErrorCode;

/**
 * F-005 - Google Play's word for what phone and what app this is, bound to one punch or one handover.
 *
 * The token means nothing here: only our server can have it read, and Google signs what it says. An app
 * that was changed, or a rooted phone, can leave the token out and can not write a good one.
 *
 * Called by the staff app only (lib/device-integrity.ts).
 */
@CapacitorPlugin(name = "DeviceIntegrity")
public class DeviceIntegrityPlugin extends Plugin {

    /** Google's side of the first request takes seconds, and one preparation serves many tokens. */
    private Task<StandardIntegrityTokenProvider> prepared;

    /** Do that slow part now, so a punch does not wait for it. */
    @PluginMethod
    public void prepare(PluginCall call) {
        provider(false);
        call.resolve();
    }

    @PluginMethod
    public void token(PluginCall call) {
        String requestHash = call.getString("requestHash");
        if (requestHash == null) {
            call.reject("requestHash is required", "missingHash");
            return;
        }
        request(requestHash, false)
            // A preparation wears out, and Google says so only when it is used.
            .continueWithTask(first -> isWornOut(first.getException()) ? request(requestHash, true) : first)
            .addOnSuccessListener(token -> {
                JSObject result = new JSObject();
                result.put("token", token.token());
                call.resolve(result);
            })
            .addOnFailureListener(e -> call.reject(e.getClass().getSimpleName(), codeOf(e), e));
    }

    private Task<StandardIntegrityToken> request(String requestHash, boolean fresh) {
        return provider(fresh).onSuccessTask(ready ->
            ready.request(StandardIntegrityTokenRequest.builder().setRequestHash(requestHash).build())
        );
    }

    private synchronized Task<StandardIntegrityTokenProvider> provider(boolean fresh) {
        boolean failed = prepared != null && prepared.isComplete() && !prepared.isSuccessful();
        if (prepared == null || failed || fresh) {
            long project = cloudProject();
            prepared = project == 0
                ? Tasks.forException(new IllegalStateException("this build has no Firebase project"))
                : IntegrityManagerFactory.createStandard(getContext()).prepareIntegrityToken(
                    PrepareIntegrityTokenRequest.builder().setCloudProjectNumber(project).build()
                );
        }
        return prepared;
    }

    private static boolean isWornOut(Exception e) {
        return e instanceof StandardIntegrityException
            && ((StandardIntegrityException) e).getErrorCode()
                == StandardIntegrityErrorCode.INTEGRITY_TOKEN_PROVIDER_INVALID;
    }

    /** Google's own number (developer.android.com/google/play/integrity/error-codes), or the kind of failure. */
    private static String codeOf(Exception e) {
        return e instanceof StandardIntegrityException
            ? String.valueOf(((StandardIntegrityException) e).getErrorCode())
            : e.getClass().getSimpleName();
    }

    /**
     * The Firebase project of google-services.json, by its number. Looked up by name because a build
     * without that file (every pull request) has no such resource to compile against.
     */
    @SuppressLint("DiscouragedApi")
    private long cloudProject() {
        Resources resources = getContext().getResources();
        String owner = resources.getResourcePackageName(R.string.app_name);
        int id = resources.getIdentifier("gcm_defaultSenderId", "string", owner);
        return id == 0 ? 0 : Long.parseLong(resources.getString(id));
    }
}
