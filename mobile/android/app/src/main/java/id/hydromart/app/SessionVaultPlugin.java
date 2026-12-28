package id.hydromart.app;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.security.keystore.UserNotAuthenticatedException;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.OAEPParameterSpec;
import javax.crypto.spec.PSource;
import javax.crypto.spec.SecretKeySpec;

/**
 * F-006 - the session at rest, behind a key the phone itself will not use until its owner has just
 * proved who they are.
 *
 * The fingerprint used to be a yes or no answered to JavaScript, with the token already read: on a
 * rooted phone the answer could be changed to yes. Here the private key lives in the Keystore and
 * works only within 30 seconds of a fingerprint, face or screen lock the system itself accepted, so
 * there is no answer to forge. Unlocking the phone counts as well: what this keeps out is somebody who
 * has the phone or its files and not its owner, not software already running as this app.
 *
 * A key PAIR, because the token is rotated every few minutes while the app is in use, long after those
 * 30 seconds: sealing needs only the public half, which asks for nobody.
 *
 * Only for a phone with a screen lock. Without one there is no owner to prove, no such key can be made,
 * and lib/secure-vault.ts keeps the session where it was before.
 */
@CapacitorPlugin(name = "SessionVault")
public class SessionVaultPlugin extends Plugin {

    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String ALIAS = "hydromart_session_owner";
    private static final String PREFERENCES = "hydromart_session_vault";
    private static final String ENTRY = "session";
    private static final int OPEN_FOR_SECONDS = 30;
    private static final int BASE64 = Base64.NO_WRAP;

    /**
     * One thread of its own: calls finish in the order they were made, and making the key pair (seconds,
     * on a slow phone) does not hold up every other plugin, which all share a single thread.
     */
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    private interface Work {
        void run() throws GeneralSecurityException, IOException;
    }

    @PluginMethod
    public void status(PluginCall call) {
        answer(call, () -> {
            JSObject result = new JSObject();
            result.put("stored", preferences().contains(ENTRY));
            result.put("secure", keyguard().isDeviceSecure());
            call.resolve(result);
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String data = call.getString("data");
        if (data == null) {
            call.reject("data is required", "missingData");
            return;
        }
        answer(call, () -> {
            String sealed = seal(data);
            // commit, not apply: a rotated token the disk never saw is one the server has already replaced.
            if (!preferences().edit().putString(ENTRY, sealed).commit()) throw new IOException("not saved");
            call.resolve();
        });
    }

    @PluginMethod
    public void read(PluginCall call) {
        answer(call, () -> {
            String sealed = preferences().getString(ENTRY, null);
            JSObject result = new JSObject();
            result.put("data", sealed == null ? JSObject.NULL : open(sealed));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void clear(PluginCall call) {
        answer(call, () -> {
            preferences().edit().clear().commit();
            keyStore().deleteEntry(ALIAS);
            call.resolve();
        });
    }

    /**
     * The phone's own PIN, pattern or password screen. For a phone whose face unlock is good enough for
     * the prompt and not for a key: the prompt says yes, the key stays shut, and this opens it.
     */
    @PluginMethod
    public void confirm(PluginCall call) {
        Intent screen = keyguard().createConfirmDeviceCredentialIntent("Hydromart", call.getString("reason"));
        if (screen == null) {
            call.reject("this phone has no screen lock", "noScreenLock");
            return;
        }
        startActivityForResult(call, screen, "confirmed");
    }

    @ActivityCallback
    private void confirmed(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_OK) call.resolve();
        else call.reject("dismissed", "userCancel");
    }

    @Override
    protected void handleOnDestroy() {
        worker.shutdown();
    }

    private void answer(PluginCall call, Work work) {
        worker.execute(() -> {
            try {
                work.run();
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName(), codeOf(e), e);
            }
        });
    }

    private static String codeOf(Throwable e) {
        for (Throwable cause = e; cause != null; cause = cause.getCause()) {
            if (cause instanceof KeyPermanentlyInvalidatedException) return "keyInvalidated";
            // Some phones only say so when the key is used, as the cause of a block size error.
            if (cause instanceof UserNotAuthenticatedException
                || String.valueOf(cause.getMessage()).contains("user not authenticated")) {
                return "notAuthenticated";
            }
        }
        return "unreadable";
    }

    private String seal(String data) throws GeneralSecurityException, IOException {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        SecretKey once = generator.generateKey();
        Cipher body = Cipher.getInstance("AES/GCM/NoPadding");
        body.init(Cipher.ENCRYPT_MODE, once);
        byte[] sealed = body.doFinal(data.getBytes(StandardCharsets.UTF_8));

        Cipher wrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding");
        wrap.init(Cipher.ENCRYPT_MODE, publicKey(), oaep());
        return encode(wrap.doFinal(once.getEncoded())) + "." + encode(body.getIV()) + "." + encode(sealed);
    }

    private String open(String entry) throws GeneralSecurityException, IOException {
        String[] parts = entry.split("\\.");
        if (parts.length != 3) throw new IOException("not an entry of ours");
        PrivateKey owner = (PrivateKey) keyStore().getKey(ALIAS, null);
        // Android deletes the key with the screen lock on some phones and only spoils it on others.
        if (owner == null) throw new KeyPermanentlyInvalidatedException();

        Cipher unwrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding");
        unwrap.init(Cipher.DECRYPT_MODE, owner, oaep());
        SecretKey once = new SecretKeySpec(unwrap.doFinal(decode(parts[0])), "AES");
        Cipher body = Cipher.getInstance("AES/GCM/NoPadding");
        body.init(Cipher.DECRYPT_MODE, once, new GCMParameterSpec(128, decode(parts[1])));
        return new String(body.doFinal(decode(parts[2])), StandardCharsets.UTF_8);
    }

    private PublicKey publicKey() throws GeneralSecurityException, IOException {
        KeyStore store = keyStore();
        if (store.containsAlias(ALIAS) && isDead(store)) store.deleteEntry(ALIAS);
        if (!store.containsAlias(ALIAS)) makeKey();
        // A copy outside the Keystore: some Android versions ask for the owner even to use the public half.
        byte[] encoded = store.getCertificate(ALIAS).getPublicKey().getEncoded();
        return KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(encoded));
    }

    /** Taking the screen lock off kills the key for good, and what it sealed afterwards could never be opened. */
    private static boolean isDead(KeyStore store) throws GeneralSecurityException {
        try {
            Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
                .init(Cipher.DECRYPT_MODE, (PrivateKey) store.getKey(ALIAS, null), oaep());
            return false;
        } catch (GeneralSecurityException e) {
            return !"notAuthenticated".equals(codeOf(e));
        }
    }

    private static void makeKey() throws GeneralSecurityException {
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(2048)
            .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA1)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
            .setUserAuthenticationRequired(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            spec.setUserAuthenticationParameters(
                OPEN_FOR_SECONDS,
                KeyProperties.AUTH_BIOMETRIC_STRONG | KeyProperties.AUTH_DEVICE_CREDENTIAL
            );
        } else {
            spec.setUserAuthenticationValidityDurationSeconds(OPEN_FOR_SECONDS);
        }
        KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, KEYSTORE);
        generator.initialize(spec.build());
        generator.generateKeyPair();
    }

    /** Spelled out: the Keystore does the mask with SHA-1 and Java's own default does it with SHA-256. */
    private static OAEPParameterSpec oaep() {
        return new OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT);
    }

    private static KeyStore keyStore() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        return store;
    }

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    private KeyguardManager keyguard() {
        return (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
    }

    private static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, BASE64);
    }

    private static byte[] decode(String text) {
        return Base64.decode(text, BASE64);
    }
}
