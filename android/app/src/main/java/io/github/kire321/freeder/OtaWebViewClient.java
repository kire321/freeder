package io.github.kire321.freeder;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.webkit.WebViewAssetLoader;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/**
 * Serves OTA-updated web bundles from app-private storage.
 *
 * The stock app assets ship inside the APK and are served by the default
 * Capacitor asset loader (super.shouldInterceptRequest). Updates downloaded
 * by the OTA client (src/ota/client.ts) live in files/ota/current/ and are
 * served under https://<host>/_ota/ so the WebView boots them with the full
 * Capacitor bridge (same origin, same plugins) — no file:// hacks.
 *
 * Files are read fully into memory: bundle files are small (the app JS is a
 * few hundred KB) and this keeps the handler stateless.
 */
public class OtaWebViewClient extends BridgeWebViewClient {

    private static final String PREFIX = "/_ota/";
    private final File otaDir;

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        MIME.put("html", "text/html");
        MIME.put("js", "text/javascript");
        MIME.put("mjs", "text/javascript");
        MIME.put("css", "text/css");
        MIME.put("json", "application/json");
        MIME.put("png", "image/png");
        MIME.put("jpg", "image/jpeg");
        MIME.put("jpeg", "image/jpeg");
        MIME.put("gif", "image/gif");
        MIME.put("svg", "image/svg+xml");
        MIME.put("webp", "image/webp");
        MIME.put("woff", "font/woff");
        MIME.put("woff2", "font/woff2");
        MIME.put("txt", "text/plain");
        MIME.put("xml", "text/xml");
        MIME.put("ico", "image/x-icon");
        MIME.put("map", "application/json");
    }

    public OtaWebViewClient(Bridge bridge) {
        super(bridge);
        this.otaDir = new File(bridge.getContext().getFilesDir(), "ota/current");
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String path = url.getPath();
        if (path != null && path.startsWith(PREFIX) && "GET".equalsIgnoreCase(request.getMethod())) {
            WebResourceResponse response = serveOtaFile(path);
            if (response != null) return response;
            // Fall through to the default loader: a missing update file 404s
            // through the normal asset path rather than hanging the boot.
        }
        return super.shouldInterceptRequest(view, request);
    }

    private WebResourceResponse serveOtaFile(String requestPath) {
        // Strip the prefix whether or not the loader already did.
        String rel = requestPath.startsWith(PREFIX)
            ? requestPath.substring(PREFIX.length())
            : requestPath;
        if (rel.isEmpty() || rel.contains("..")) return null;
        File file = new File(otaDir, rel);
        if (!file.isFile()) return null;

        byte[] body;
        try (InputStream in = new FileInputStream(file)) {
            java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            body = buf.toByteArray();
        } catch (IOException e) {
            return null;
        }

        String name = file.getName();
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
        String mime = MIME.getOrDefault(ext, "application/octet-stream");

        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        return new WebResourceResponse(mime, "utf-8", 200, "OK", headers,
            new ByteArrayInputStream(body));
    }

    // Unused but referenced in some Capacitor versions' two-arg path.
    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
        if (url != null) {
            Uri uri = Uri.parse(url);
            String path = uri.getPath();
            if (path != null && path.startsWith(PREFIX)) {
                WebResourceResponse response = serveOtaFile(path);
                if (response != null) return response;
            }
        }
        return super.shouldInterceptRequest(view, url);
    }
}
