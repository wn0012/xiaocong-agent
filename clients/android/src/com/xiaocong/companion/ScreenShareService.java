package com.xiaocong.companion;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public class ScreenShareService extends Service {
    public static final String ACTION_START = "com.xiaocong.companion.START_SHARE";
    public static final String ACTION_STOP = "com.xiaocong.companion.STOP_SHARE";
    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_DATA = "data";
    private static final String CHANNEL_ID = "xiaocong_share";
    private static final int NOTIF_ID = 3098;

    public interface FrameListener {
        void onFrame(String base64Jpeg, int width, int height, double changeScore);
        void onStateChanged(boolean active, String message);
    }

    private static volatile FrameListener listener;
    private static volatile boolean running = false;

    public static void setListener(FrameListener l) {
        listener = l;
    }

    public static boolean isRunning() {
        return running;
    }

    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread workerThread;
    private Handler workerHandler;
    private int capWidth = 720;
    private int capHeight = 1280;
    private int[] prevThumb = null;
    private final Runnable captureTick = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            captureLatestFrame();
            if (workerHandler != null) workerHandler.postDelayed(this, 2000);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stopSharing("已停止屏幕共享");
            return START_NOT_STICKY;
        }
        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        if (resultCode == 0 || data == null) {
            stopSharing("未获取到屏幕共享授权");
            return START_NOT_STICKY;
        }

        startInForeground();
        startProjection(resultCode, data);
        return START_NOT_STICKY;
    }

    private void startInForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "小丛陪看共享", NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(ch);
        }
        Notification.Builder nb = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        Notification notif = nb
                .setContentTitle("小丛正在陪看你的屏幕")
                .setContentText("切回应用或点停止共享可随时结束")
                .setSmallIcon(android.R.drawable.ic_menu_view)
                .setOngoing(true)
                .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIF_ID, notif);
        }
    }

    private void startProjection(int resultCode, Intent data) {
        stopProjectionOnly();
        DisplayMetrics dm = new DisplayMetrics();
        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        wm.getDefaultDisplay().getRealMetrics(dm);
        int sw = Math.max(1, dm.widthPixels);
        int sh = Math.max(1, dm.heightPixels);
        float scale = Math.min(1.0f, 720.0f / Math.max(sw, 1));
        capWidth = Math.max(2, Math.round(sw * scale) & ~1);
        capHeight = Math.max(2, Math.round(sh * scale) & ~1);

        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        projection = mpm.getMediaProjection(resultCode, data);
        if (projection == null) {
            stopSharing("系统未授予屏幕共享会话");
            return;
        }
        workerThread = new HandlerThread("XiaocongShare");
        workerThread.start();
        workerHandler = new Handler(workerThread.getLooper());

        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                stopSharing("系统已结束屏幕共享");
            }
        }, workerHandler);

        imageReader = ImageReader.newInstance(capWidth, capHeight, PixelFormat.RGBA_8888, 2);
        virtualDisplay = projection.createVirtualDisplay(
                "XiaocongShareDisplay",
                capWidth,
                capHeight,
                dm.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                workerHandler);

        running = true;
        prevThumb = null;
        if (listener != null) listener.onStateChanged(true, "手机共享中 " + capWidth + "x" + capHeight);
        workerHandler.postDelayed(captureTick, 400);
    }

    private void captureLatestFrame() {
        Image img = null;
        try {
            if (imageReader == null) return;
            img = imageReader.acquireLatestImage();
            if (img == null) return;
            Image.Plane[] planes = img.getPlanes();
            if (planes == null || planes.length == 0) return;

            ByteBuffer buffer = planes[0].getBuffer();
            int pixelStride = planes[0].getPixelStride();
            int rowStride = planes[0].getRowStride();
            int rowPadding = rowStride - pixelStride * capWidth;
            int bmpW = capWidth + rowPadding / Math.max(1, pixelStride);

            Bitmap rawBmp = Bitmap.createBitmap(bmpW, capHeight, Bitmap.Config.ARGB_8888);
            rawBmp.copyPixelsFromBuffer(buffer);
            Bitmap cropped = (bmpW == capWidth) ? rawBmp : Bitmap.createBitmap(rawBmp, 0, 0, capWidth, capHeight);
            if (cropped != rawBmp) rawBmp.recycle();

            double diff = computeChangeScore(cropped);
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            cropped.compress(Bitmap.CompressFormat.JPEG, 60, baos);
            cropped.recycle();

            String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
            if (listener != null) listener.onFrame(b64, capWidth, capHeight, diff);
        } catch (Throwable ignored) {
        } finally {
            if (img != null) {
                try { img.close(); } catch (Throwable ignored) {}
            }
        }
    }

    private double computeChangeScore(Bitmap bmp) {
        Bitmap thumb = Bitmap.createScaledBitmap(bmp, 32, 18, false);
        int[] cur = new int[32 * 18];
        thumb.getPixels(cur, 0, 32, 0, 0, 32, 18);
        thumb.recycle();
        double score = 0.35;
        if (prevThumb != null && prevThumb.length == cur.length) {
            long sum = 0;
            for (int i = 0; i < cur.length; i++) {
                int c1 = cur[i], c2 = prevThumb[i];
                sum += Math.abs(((c1 >> 16) & 0xFF) - ((c2 >> 16) & 0xFF))
                        + Math.abs(((c1 >> 8) & 0xFF) - ((c2 >> 8) & 0xFF))
                        + Math.abs((c1 & 0xFF) - (c2 & 0xFF));
            }
            score = sum / (32.0 * 18.0 * 3.0 * 255.0);
        }
        prevThumb = cur;
        return Math.round(score * 1000.0) / 1000.0;
    }

    private void stopProjectionOnly() {
        running = false;
        if (workerHandler != null) {
            workerHandler.removeCallbacksAndMessages(null);
            workerHandler = null;
        }
        if (workerThread != null) {
            try { workerThread.quitSafely(); } catch (Throwable ignored) {}
            workerThread = null;
        }
        if (virtualDisplay != null) {
            try { virtualDisplay.release(); } catch (Throwable ignored) {}
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try { imageReader.close(); } catch (Throwable ignored) {}
            imageReader = null;
        }
        if (projection != null) {
            try { projection.stop(); } catch (Throwable ignored) {}
            projection = null;
        }
    }

    private void stopSharing(String reason) {
        stopProjectionOnly();
        if (listener != null) listener.onStateChanged(false, reason);
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopProjectionOnly();
        super.onDestroy();
    }
}
