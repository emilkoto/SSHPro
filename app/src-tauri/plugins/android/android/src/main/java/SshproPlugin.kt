package com.sshpro.android

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEYSTORE = "AndroidKeyStore"
private const val KEY_ALIAS = "sshpro.secrets"
private const val PREFERENCES = "sshpro_secrets"
private const val TRANSFORMATION = "AES/GCM/NoPadding"
private const val IV_BYTES = 12
private const val TAG_BITS = 128

/** Not in the SDK the plugin compiles against under this name on every level. */
private const val ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
private const val REQUEST_LOCAL_NETWORK = 7301
private const val REQUEST_NOTIFICATIONS = 7302

@InvokeArg
class KeyArgs {
    lateinit var key: String
}

@InvokeArg
class SetArgs {
    lateinit var key: String
    lateinit var value: String
}

@InvokeArg
class SessionsArgs {
    var count: Int = 0
    var title: String = "SSHPro"
    var text: String = ""
}

/**
 * The Android half of the app: its secret store, the service that keeps
 * sessions alive in the background, and the permissions both need.
 *
 * Secrets are each encrypted with an AES-GCM key held by the Android Keystore
 * and stored in private preferences as base64(iv || ciphertext). The key cannot
 * be exported, so the preferences file is useless off this device. It does not
 * ask for the screen lock: the app syncs and reconnects without the user in
 * front of it.
 */
@TauriPlugin
class SshproPlugin(private val activity: Activity) : Plugin(activity) {
    private val preferences: SharedPreferences by lazy {
        activity.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    }
    private var askedNotifications = false

    override fun load(webView: WebView) {
        super.load(webView)
        // The interface is dark in every theme: light icons on the system bars.
        WindowCompat.getInsetsController(activity.window, webView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        // An SSH client is of little use without the LAN and the VPNs.
        if (Build.VERSION.SDK_INT >= 36) request(ACCESS_LOCAL_NETWORK, REQUEST_LOCAL_NETWORK)
    }

    private fun request(permission: String, code: Int) {
        if (ContextCompat.checkSelfPermission(activity, permission) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(activity, arrayOf(permission), code)
        }
    }

    // ── Secrets ──────────────────────────────────────────

    @Synchronized
    private fun key(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encrypt(name: String, value: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        // Bound to its name, so one stored value cannot be swapped for another.
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val sealed = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(cipher.iv + sealed, Base64.NO_WRAP)
    }

    private fun decrypt(name: String, stored: String): String {
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val plain = cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES)
        return String(plain, Charsets.UTF_8)
    }

    @Command
    fun getSecret(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            val stored = preferences.getString(args.key, null)
            val ret = JSObject()
            ret.put("value", if (stored == null) JSONObject.NULL else decrypt(args.key, stored))
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.javaClass.simpleName)
        }
    }

    @Command
    fun setSecret(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SetArgs::class.java)
            // commit(), not apply(): the vault's key must be on disk before it is used.
            val saved = preferences.edit().putString(args.key, encrypt(args.key, args.value)).commit()
            if (!saved) throw IllegalStateException("could not write the secret")
            invoke.resolve(JSObject())
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.javaClass.simpleName)
        }
    }

    @Command
    fun deleteSecret(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            preferences.edit().remove(args.key).commit()
            invoke.resolve(JSObject())
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.javaClass.simpleName)
        }
    }

    // ── Sessions in the background ───────────────────────

    @Command
    fun setSessions(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SessionsArgs::class.java)
            if (args.count > 0) {
                // The service runs without it; only its notification is hidden.
                if (!askedNotifications && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    askedNotifications = true
                    request(Manifest.permission.POST_NOTIFICATIONS, REQUEST_NOTIFICATIONS)
                }
                SessionService.start(activity, args.title, args.text)
            } else {
                SessionService.stop(activity)
            }
            invoke.resolve(JSObject())
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.javaClass.simpleName)
        }
    }

    /** "Back" with nothing to go back to: step aside, do not finish the activity. */
    @Command
    fun moveToBack(invoke: Invoke) {
        activity.moveTaskToBack(true)
        invoke.resolve(JSObject())
    }
}
