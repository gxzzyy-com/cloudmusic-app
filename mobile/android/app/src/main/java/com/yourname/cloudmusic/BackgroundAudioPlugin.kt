package com.yourname.cloudmusic

import android.content.Intent
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject

/**
 * BackgroundAudio：把 H5 播放层接到原生 MediaPlayer（前台服务）上。
 * JS 侧见 www/player.js。
 */
@CapacitorPlugin(name = "BackgroundAudio")
class BackgroundAudioPlugin : Plugin() {

    override fun load() {
        BackgroundAudioService.listener = { event, data ->
            notifyListeners(event, JSObject.fromJSONObject(data))
        }
    }

    override fun handleOnDestroy() {
        BackgroundAudioService.listener = null
    }

    private fun send(action: String, fill: (Intent) -> Unit = {}) {
        val intent = Intent(context, BackgroundAudioService::class.java).setAction(action)
        fill(intent)
        try {
            context.startService(intent)
        } catch (e: Exception) {
            // 后台限制等情况下启动失败，下次点击播放会重试
        }
    }

    @PluginMethod
    fun setQueue(call: PluginCall) {
        val songs = call.getArray("songs") ?: JSONArray()
        val payload = JSONObject()
            .put("songs", songs)
            .put("index", call.getInt("index") ?: 0)
            .put("repeatMode", call.getString("repeatMode") ?: "list")
            .put("shuffle", call.getBoolean("shuffle") ?: false)
            .put("autoplay", call.getBoolean("autoplay") ?: true)
        send(BackgroundAudioService.ACTION_SET_QUEUE) { it.putExtra("queue", payload.toString()) }
        call.resolve()
    }

    @PluginMethod
    fun playIndex(call: PluginCall) {
        val index = call.getInt("index") ?: 0
        send(BackgroundAudioService.ACTION_PLAY_INDEX) { it.putExtra("index", index) }
        call.resolve()
    }

    @PluginMethod
    fun play(call: PluginCall) {
        send(BackgroundAudioService.ACTION_PLAY)
        call.resolve()
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        send(BackgroundAudioService.ACTION_PAUSE)
        call.resolve()
    }

    @PluginMethod
    fun seek(call: PluginCall) {
        val position = ((call.getDouble("position") ?: 0.0) * 1000).toLong()
        send(BackgroundAudioService.ACTION_SEEK) { it.putExtra("position", position) }
        call.resolve()
    }

    @PluginMethod
    fun next(call: PluginCall) {
        send(BackgroundAudioService.ACTION_NEXT)
        call.resolve()
    }

    @PluginMethod
    fun previous(call: PluginCall) {
        send(BackgroundAudioService.ACTION_PREV)
        call.resolve()
    }

    @PluginMethod
    fun setRepeatMode(call: PluginCall) {
        val mode = call.getString("mode") ?: "list"
        send(BackgroundAudioService.ACTION_REPEAT) { it.putExtra("mode", mode) }
        call.resolve()
    }

    @PluginMethod
    fun setShuffle(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        send(BackgroundAudioService.ACTION_SHUFFLE) { it.putExtra("enabled", enabled) }
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        send(BackgroundAudioService.ACTION_STOP)
        call.resolve()
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        val state = BackgroundAudioService.lastState
        val out = JSObject()
        out.put("isPlaying", state.optBoolean("isPlaying", false))
        out.put("position", state.optDouble("position", 0.0))
        out.put("duration", state.optDouble("duration", 0.0))
        out.put("index", state.optInt("index", 0))
        call.resolve(out)
    }
}
