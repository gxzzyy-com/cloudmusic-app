import Foundation
import Capacitor
import AVFoundation
import MediaPlayer
import UIKit

/**
 * BackgroundAudio：iOS 侧用 AVPlayer 播放，音频会话设成 playback，
 * 配合 Info.plist 的 UIBackgroundModes=audio，锁屏/切后台都能继续放。
 * 同时把曲目信息写进"正在播放"，锁屏、耳机线控、车机都能控制。
 */
@objc(BackgroundAudioPlugin)
public class BackgroundAudioPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "BackgroundAudioPlugin"
    public let jsName = "BackgroundAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playIndex", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "next", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "previous", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRepeatMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setShuffle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise)
    ]

    private var player: AVPlayer?
    private var queue: [[String: Any]] = []
    private var index = 0
    private var repeatMode = "list"
    private var shuffle = false
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var artwork: MPMediaItemArtwork?
    private var artworkURL: String?
    private var artworkTask: URLSessionDataTask?
    private var itemStatusObs: NSKeyValueObservation?
    private var lastState: [String: Any] = ["isPlaying": false, "position": 0.0, "duration": 0.0, "index": 0]

    override public func load() {
        activateSession()
        setupRemoteCommands()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        teardownPlayer()
    }

    /* ---------------- 音频会话 ---------------- */

    private func activateSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            print("[BackgroundAudio] 音频会话设置失败: \(error)")
        }
    }

    @objc private func handleInterruption(_ note: Notification) {
        guard
            let info = note.userInfo,
            let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }

        if type == .ended {
            let rawOptions = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            if AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume) {
                play()
            }
        }
    }

    /* ---------------- 插件方法 ---------------- */

    @objc public func setQueue(_ call: CAPPluginCall) {
        queue = (call.getArray("songs") as? [[String: Any]]) ?? []
        repeatMode = call.getString("repeatMode") ?? "list"
        shuffle = call.getBool("shuffle") ?? false
        let start = call.getInt("index") ?? 0
        let autoplay = call.getBool("autoplay") ?? true
        prepare(index: start, autoplay: autoplay)
        call.resolve()
    }

    @objc public func playIndex(_ call: CAPPluginCall) {
        prepare(index: call.getInt("index") ?? 0, autoplay: true)
        call.resolve()
    }

    @objc public func play(_ call: CAPPluginCall) {
        play()
        call.resolve()
    }

    @objc public func pause(_ call: CAPPluginCall) {
        pause()
        call.resolve()
    }

    @objc public func seek(_ call: CAPPluginCall) {
        seek(to: call.getDouble("position") ?? 0)
        call.resolve()
    }

    @objc public func next(_ call: CAPPluginCall) {
        skip(1)
        call.resolve()
    }

    @objc public func previous(_ call: CAPPluginCall) {
        if let p = player, CMTimeGetSeconds(p.currentTime()) > 4 {
            seek(to: 0)
        } else {
            skip(-1)
        }
        call.resolve()
    }

    @objc public func setRepeatMode(_ call: CAPPluginCall) {
        repeatMode = call.getString("mode") ?? "list"
        call.resolve()
    }

    @objc public func setShuffle(_ call: CAPPluginCall) {
        shuffle = call.getBool("enabled") ?? false
        call.resolve()
    }

    @objc public func stop(_ call: CAPPluginCall) {
        teardownPlayer()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        emitState()
        call.resolve()
    }

    @objc public func getState(_ call: CAPPluginCall) {
        call.resolve(lastState)
    }

    /* ---------------- 播放实现 ---------------- */

    private func prepare(index rawIndex: Int, autoplay: Bool) {
        guard !queue.isEmpty else {
            notifyListeners("playbackError", data: ["message": "播放列表为空"])
            return
        }
        var i = rawIndex % queue.count
        if i < 0 { i += queue.count }
        index = i

        let item = queue[i]
        guard let url = mediaURL(item) else {
            notifyListeners("playbackError", data: ["message": "音频地址为空"])
            return
        }

        teardownPlayer()
        let asset = AVURLAsset(url: url)
        let playerItem = AVPlayerItem(asset: asset)
        let newPlayer = AVPlayer(playerItem: playerItem)
        newPlayer.automaticallyWaitsToMinimizeStalling = true
        player = newPlayer
        addObservers(for: newPlayer)

        updateNowPlaying(item: item, elapsed: 0)
        notifyListeners("trackChange", data: ["index": index, "auto": autoplay])
        if autoplay { newPlayer.play() }
        emitState()
    }

    private func mediaURL(_ item: [String: Any]) -> URL? {
        guard let s = item["url"] as? String, !s.isEmpty else { return nil }
        if s.hasPrefix("file://") { return URL(string: s) }
        if s.hasPrefix("/") { return URL(fileURLWithPath: s) }
        return URL(string: s)
    }

    private func addObservers(for p: AVPlayer) {
        // 监听播放项状态：AVPlayer 出错默认是静默的（不报错不播放），必须自己转成 playbackError
        itemStatusObs?.invalidate()
        itemStatusObs = p.currentItem?.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard let self = self else { return }
            if item.status == .failed {
                let why = item.error?.localizedDescription ?? "未知错误"
                self.notifyListeners("playbackError", data: ["message": "原生播放失败：" + why])
            }
        }
        let interval = CMTime(seconds: 0.5, preferredTimescale: 600)
        timeObserver = p.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] _ in
            self?.emitState()
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: p.currentItem,
            queue: .main
        ) { [weak self] _ in
            self?.handleTrackEnd()
        }
    }

    private func teardownPlayer() {
        itemStatusObs?.invalidate()
        itemStatusObs = nil
        if let obs = timeObserver, let p = player {
            p.removeTimeObserver(obs)
        }
        timeObserver = nil
        if let end = endObserver {
            NotificationCenter.default.removeObserver(end)
        }
        endObserver = nil
        player?.pause()
        player = nil
    }

    private func play() {
        activateSession()
        if player == nil {
            prepare(index: index, autoplay: true)
            return
        }
        player?.play()
        emitState()
    }

    private func pause() {
        player?.pause()
        emitState()
    }

    private func seek(to seconds: Double) {
        guard let p = player else { return }
        let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        p.seek(to: time)
        emitState()
    }

    private func skip(_ direction: Int) {
        let next = direction > 0 ? nextIndex(auto: true) : prevIndex()
        if next < 0 {
            pause()
            return
        }
        prepare(index: next, autoplay: true)
    }

    private func nextIndex(auto: Bool) -> Int {
        guard !queue.isEmpty else { return -1 }
        if repeatMode == "one" && auto { return index }
        if shuffle && queue.count > 1 {
            var n = index
            while n == index { n = Int.random(in: 0..<queue.count) }
            return n
        }
        if index >= queue.count - 1 { return repeatMode == "off" ? -1 : 0 }
        return index + 1
    }

    private func prevIndex() -> Int {
        guard !queue.isEmpty else { return -1 }
        return index <= 0 ? queue.count - 1 : index - 1
    }

    private func handleTrackEnd() {
        let next = nextIndex(auto: true)
        if next < 0 {
            pause()
            return
        }
        if next == index {
            seek(to: 0)
            play()
            return
        }
        prepare(index: next, autoplay: true)
    }

    private func currentItem() -> [String: Any]? {
        guard queue.indices.contains(index) else { return nil }
        return queue[index]
    }

    /* ---------------- 状态与锁屏 ---------------- */

    private func emitState() {
        let pos = player.map { CMTimeGetSeconds($0.currentTime()) } ?? 0
        var dur = 0.0
        if let item = player?.currentItem {
            let d = CMTimeGetSeconds(item.duration)
            if d.isFinite && d > 0 { dur = d }
        }
        if dur <= 0, let d = currentItem()?["duration"] as? Double, d > 0 { dur = d }

        let playing = (player?.rate ?? 0) != 0
        let state: [String: Any] = [
            "isPlaying": playing,
            "position": pos.isFinite ? pos : 0,
            "duration": dur,
            "index": index
        ]
        lastState = state
        notifyListeners("stateChange", data: state)
        refreshNowPlaying(elapsed: pos, playing: playing)
    }

    private func updateNowPlaying(item: [String: Any], elapsed: Double) {
        var info: [String: Any] = [:]
        info[MPMediaItemPropertyTitle] = item["title"] as? String ?? ""
        info[MPMediaItemPropertyArtist] = item["artist"] as? String ?? ""
        info[MPMediaItemPropertyAlbumTitle] = item["album"] as? String ?? ""
        if let d = item["duration"] as? Double, d > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = d
        }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed
        info[MPNowPlayingInfoPropertyPlaybackRate] = (player?.rate ?? 0) != 0 ? 1.0 : 0.0
        if let art = artwork { info[MPMediaItemPropertyArtwork] = art }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        loadArtwork(item["cover"] as? String)
    }

    private func refreshNowPlaying(elapsed: Double, playing: Bool) {
        guard var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed.isFinite ? elapsed : 0
        info[MPNowPlayingInfoPropertyPlaybackRate] = playing ? 1.0 : 0.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func loadArtwork(_ urlString: String?) {
        guard let s = urlString, !s.isEmpty, let url = URL(string: s) else { return }
        if artworkURL == s && artwork != nil { return }
        artworkURL = s
        artworkTask?.cancel()
        artworkTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data = data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self = self, self.artworkURL == s else { return }
                self.artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                if let item = self.currentItem() {
                    let elapsed = self.player.map { CMTimeGetSeconds($0.currentTime()) } ?? 0
                    self.updateNowPlaying(item: item, elapsed: elapsed)
                }
            }
        }
        artworkTask?.resume()
    }

    private func setupRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.removeTarget(nil)
        center.pauseCommand.removeTarget(nil)
        center.togglePlayPauseCommand.removeTarget(nil)
        center.nextTrackCommand.removeTarget(nil)
        center.previousTrackCommand.removeTarget(nil)
        center.changePlaybackPositionCommand.removeTarget(nil)

        center.playCommand.addTarget { [weak self] _ in
            self?.play()
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.pause()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            if (self.player?.rate ?? 0) != 0 {
                self.pause()
            } else {
                self.play()
            }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.skip(1)
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.skip(-1)
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self?.seek(to: e.positionTime)
            return .success
        }
    }
}
