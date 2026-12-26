import Foundation
import Capacitor
import AVFoundation
import MediaPlayer
import UIKit

/**
 * 边下边播的取流器：第三方网盘（opendrive）跳转后的地址没有 .mp3 后缀，
 * Content-Type 还是 application/octet-stream，AVPlayer 直接播会报 -11828 CannotOpen。
 * 这里由 App 自己带 Range 去取字节，并明确告诉 AVPlayer：这是 mp3、支持 Range、总长度多少。
 * 好处是首播不用等整首下载完，边下边放；缓存文件仍然交给插件层管理。
 */
final class StreamResourceLoader: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate {

    static let scheme = "cmstream"
    static let userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"

    private final class Job {
        let request: AVAssetResourceLoadingRequest
        var remaining: Int64
        var skip: Int64 = 0
        var started = false
        var task: URLSessionDataTask?
        init(request: AVAssetResourceLoadingRequest, remaining: Int64) {
            self.request = request
            self.remaining = remaining
        }
    }

    let queue: OperationQueue
    private let remote: URL
    private var session: URLSession!
    private var total: Int64 = 0
    private var lengthWaiters: [() -> Void] = []
    private var probing = false
    private var jobs: [Int: Job] = [:]

    init(remote: URL) {
        self.remote = remote
        let q = OperationQueue()
        q.name = "cm.stream"
        q.maxConcurrentOperationCount = 1
        self.queue = q
        super.init()
        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = 30
        self.session = URLSession(configuration: cfg, delegate: self, delegateQueue: q)
    }

    func cancelAll() {
        for (id, job) in jobs {
            job.task?.cancel()
            if !job.request.isFinished && !job.request.isCancelled {
                job.request.finishLoading(with: NSError(domain: "BackgroundAudio", code: -1))
            }
            jobs[id] = nil
        }
    }

    /* ---------------- AVAssetResourceLoader ---------------- */

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        serve(loadingRequest)
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        for (id, job) in jobs where job.request === loadingRequest {
            job.task?.cancel()
            jobs[id] = nil
        }
    }

    /* ---------------- 内部实现 ---------------- */

    private func serve(_ request: AVAssetResourceLoadingRequest) {
        ensureLength { [weak self] in
            guard let self = self else { return }
            if let info = request.contentInformationRequest {
                info.contentType = "public.mp3"
                info.contentLength = self.total
                info.isByteRangeAccessSupported = true
            }
            guard let dr = request.dataRequest, self.total > 0,
                  !request.isFinished, !request.isCancelled else {
                if !request.isFinished && !request.isCancelled { request.finishLoading() }
                return
            }
            self.fetch(request, dr)
        }
    }

    /// 先探一次总长度（Range 0-1 看 Content-Range），结果复用给后续所有请求
    private func ensureLength(_ done: @escaping () -> Void) {
        if total > 0 {
            done()
            return
        }
        lengthWaiters.append(done)
        guard !probing else { return }
        probing = true

        var req = URLRequest(url: remote)
        req.setValue("bytes=0-1", forHTTPHeaderField: "Range")
        req.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        session.dataTask(with: req) { [weak self] _, resp, err in
            guard let self = self else { return }
            if let http = resp as? HTTPURLResponse {
                if let cr = http.value(forHTTPHeaderField: "Content-Range"),
                   let slash = cr.lastIndex(of: "/") {
                    let tail = String(cr[cr.index(after: slash)...]).trimmingCharacters(in: .whitespaces)
                    self.total = Int64(tail) ?? 0
                }
                if self.total <= 0 && http.statusCode == 200 {
                    self.total = http.expectedContentLength
                }
            }
            if self.total <= 0 {
                print("[BackgroundAudio] 取不到音频长度：" + (err?.localizedDescription ?? "-"))
            }
            self.probing = false
            let waiters = self.lengthWaiters
            self.lengthWaiters = []
            for w in waiters { w() }
        }.resume()
    }

    private func fetch(_ request: AVAssetResourceLoadingRequest, _ dr: AVAssetResourceLoadingDataRequest) {
        let start = dr.requestedOffset
        var req = URLRequest(url: remote)
        req.setValue("bytes=\(start)-", forHTTPHeaderField: "Range")
        req.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")

        let want = Int64(dr.requestedLength)
        let job = Job(request: request, remaining: want > 0 && want < 40_000_000 ? want : Int64.max)
        let task = session.dataTask(with: req)
        job.task = task
        jobs[task.taskIdentifier] = job
        task.resume()
    }

    /* ---------------- URLSessionDataDelegate ---------------- */

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let job = jobs[dataTask.taskIdentifier] else { return }
        if !job.started {
            job.started = true
            // 服务器忽略 Range 直接整段返回时，要把开头多余的字节跳掉
            if let http = dataTask.response as? HTTPURLResponse, http.statusCode == 200 {
                job.skip = job.request.dataRequest?.requestedOffset ?? 0
            }
        }
        var chunk = data
        if job.skip > 0 {
            if Int64(chunk.count) <= job.skip {
                job.skip -= Int64(chunk.count)
                return
            }
            chunk = chunk.subdata(in: Int(job.skip)..<chunk.count)
            job.skip = 0
        }
        if job.remaining != Int64.max {
            if Int64(chunk.count) > job.remaining { chunk = chunk.prefix(Int(job.remaining)) }
            job.remaining -= Int64(chunk.count)
        }
        if chunk.isEmpty { return }
        job.request.dataRequest?.respond(with: chunk)
        if job.remaining == 0, !job.request.isFinished {
            jobs[dataTask.taskIdentifier] = nil
            dataTask.cancel()
            job.request.finishLoading()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let job = jobs[task.taskIdentifier] else { return }
        jobs[task.taskIdentifier] = nil
        if job.request.isFinished || job.request.isCancelled { return }
        if let e = error {
            job.request.finishLoading(with: e)
        } else {
            job.request.finishLoading()
        }
    }
}

/**
 * BackgroundAudio：iOS 侧用 AVPlayer 播放，音频会话设成 playback，
 * 配合 Info.plist 的 UIBackgroundModes=audio，锁屏/切后台都能继续放。
 * 同时把曲目信息写进"正在播放"，锁屏、耳机线控、车机都能控制。
 *
 * 播放策略（针对第三方网盘音源）：
 *   1. 本地文件（离线下载 / 上次的缓冲文件）直接播；
 *   2. 远端先直连流播；
 *   3. 直连被拒（网盘常把跳转后的响应标成 application/octet-stream，
 *      AVFoundation 认不出格式，报 AVFoundationErrorDomain/-11828 Cannot Open）
 *      时，把整首下到本地缓存再播，之后每次都能秒开。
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

    /* 兜底播放用 */
    private var currentRemote: URL?
    private var currentId = 0
    private var buffering = false
    private var bufferTask: URLSessionDownloadTask?
    private var streamLoader: StreamResourceLoader?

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
        queue = parseSongs(call.getArray("songs"))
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
        currentId = intValue(item["id"])
        currentRemote = nil
        buffering = false
        bufferTask?.cancel()
        bufferTask = nil

        // 1) 本地文件（离线下载，或上次播放时缓冲下来的）直接播
        if let local = localFileURL(item) {
            print("[BackgroundAudio] 本地播放 " + local.lastPathComponent)
            openPlayer(url: local, item: item, autoplay: autoplay)
            return
        }

        // 2) 远端直连
        guard let remote = mediaURL(item) else {
            let raw = rawURLString(item)
            let msg = raw.isEmpty
                ? "音频地址为空（第 \(index + 1) 首，歌曲 id=\(item["id"] ?? "-")）"
                : "地址无法解析：" + String(raw.prefix(120))
            print("[BackgroundAudio] " + msg)
            notifyListeners("playbackError", data: ["message": msg])
            return
        }
        currentRemote = remote
        print("[BackgroundAudio] 直连播放 " + remote.absoluteString)
        openPlayer(url: remote, item: item, autoplay: true)
    }

    private func intValue(_ v: Any?) -> Int {
        if let i = v as? Int { return i }
        if let n = v as? NSNumber { return n.intValue }
        if let s = v as? String { return Int(s) ?? 0 }
        return 0
    }

    /// 把 JS 传过来的数组逐个转成 [String: Any]，避免整体 as? 失败导致整队丢失
    private func parseSongs(_ arr: [Any]?) -> [[String: Any]] {
        guard let arr = arr else { return [] }
        var out: [[String: Any]] = []
        for el in arr {
            if let d = el as? [String: Any] {
                out.append(d)
            } else if let d = el as? NSDictionary {
                var m: [String: Any] = [:]
                for (k, v) in d {
                    if let key = k as? String { m[key] = v }
                }
                out.append(m)
            }
        }
        return out
    }

    /// 取原始地址字符串：兼容 url / playUrl / src 三种键，并处理 NSNull
    private func rawURLString(_ item: [String: Any]) -> String {
        for key in ["url", "playUrl", "src"] {
            if let s = item[key] as? String, !s.isEmpty { return s }
        }
        return ""
    }

    private func mediaURL(_ item: [String: Any]) -> URL? {
        let s = rawURLString(item)
        guard !s.isEmpty else { return nil }
        if s.hasPrefix("file://") { return URL(string: s) }
        if s.hasPrefix("/") { return URL(fileURLWithPath: s) }
        // 音源地址常带中文和空格（如 “陆英豪 - 离别.mp3”），
        // URL(string:) 遇到空格直接返回 nil，所以自己按 RFC3986 编码（保留已有 %XX，避免二次编码）
        let encoded = encodeInvalidURLChars(s)
        if let u = URL(string: encoded) { return u }
        return URL(string: s)
    }

    /// 只给不合法的字符做百分号编码，已存在的 %XX 原样保留
    private func encodeInvalidURLChars(_ s: String) -> String {
        let allowed = CharacterSet(charactersIn:
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=")
        var out = ""
        let chars = Array(s)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "%", i + 2 < chars.count, chars[i + 1].isHexDigit, chars[i + 2].isHexDigit {
                out.append(ch)
                out.append(chars[i + 1])
                out.append(chars[i + 2])
                i += 3
                continue
            }
            if let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1, allowed.contains(scalar) {
                out.append(ch)
            } else {
                out += String(ch).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? String(ch)
            }
            i += 1
        }
        return out
    }

    /* ---------------- 本地缓存 ---------------- */

    private func cacheDir() -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("bgcache", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    private func cacheURL(id: Int, ext: String) -> URL {
        return cacheDir().appendingPathComponent("bg-\(id).\(ext)")
    }

    private func extOf(_ s: String) -> String {
        let path = s.components(separatedBy: "?").first ?? s
        if let dot = path.lastIndex(of: ".") {
            let e = String(path[path.index(after: dot)...]).lowercased()
            if ["mp3", "m4a", "aac", "flac", "wav", "ogg"].contains(e) { return e }
        }
        return "mp3"
    }

    private func localFileURL(_ item: [String: Any]) -> URL? {
        let s = rawURLString(item)
        if s.hasPrefix("file://") { return URL(string: s) }
        if s.hasPrefix("/") {
            let u = URL(fileURLWithPath: s)
            if FileManager.default.fileExists(atPath: u.path) { return u }
        }
        if currentId > 0 {
            let cached = cacheURL(id: currentId, ext: extOf(s))
            if FileManager.default.fileExists(atPath: cached.path) { return cached }
        }
        return nil
    }

    /* ---------------- 播放器 ---------------- */

    private func openPlayer(url: URL, item: [String: Any], autoplay: Bool) {
        teardownPlayer()

        let asset: AVURLAsset
        if url.isFileURL {
            streamLoader = nil
            asset = AVURLAsset(url: url)
        } else {
            // 远端流：换成自定义 scheme，交给 StreamResourceLoader 边下边播
            var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            comps?.scheme = StreamResourceLoader.scheme
            let loader = StreamResourceLoader(remote: url)
            let streaming = AVURLAsset(url: comps?.url ?? url)
            streaming.resourceLoader.setDelegate(loader, queue: loader.queue)
            streamLoader = loader
            asset = streaming
        }

        let playerItem = AVPlayerItem(asset: asset)
        let newPlayer = AVPlayer(playerItem: playerItem)
        newPlayer.automaticallyWaitsToMinimizeStalling = true
        player = newPlayer
        addObservers(for: newPlayer, item: item)

        updateNowPlaying(item: item, elapsed: 0)
        notifyListeners("trackChange", data: ["index": index, "auto": autoplay])
        if autoplay { newPlayer.play() }
        emitState()
    }

    private func addObservers(for p: AVPlayer, item: [String: Any]) {
        // AVPlayer 出错默认是静默的（不报错、不播放），必须自己盯着 status
        itemStatusObs?.invalidate()
        itemStatusObs = p.currentItem?.observe(\.status, options: [.new]) { [weak self] observed, _ in
            guard let self = self else { return }
            if observed.status == .failed {
                self.handleItemFailure(item)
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

    /// 直连失败：先整首下到本地缓存再播（等同一首“临时离线”）
    private func handleItemFailure(_ item: [String: Any]) {
        let err = player?.currentItem?.error as NSError?
        let why = err?.localizedDescription ?? "未知错误"
        let code = err.map { "\($0.domain)/\($0.code)" } ?? "-"
        print("[BackgroundAudio] 直连失败 \(code)：\(why)")

        if let remote = currentRemote, !buffering {
            downloadThenPlay(remote: remote, item: item, reason: code + "：" + why)
            return
        }
        notifyListeners("playbackError", data: ["message": "播放失败 \(code)：\(why)"])
    }

    private func downloadThenPlay(remote: URL, item: [String: Any], reason: String) {
        buffering = true
        notifyListeners("buffering", data: ["index": index, "url": remote.absoluteString])
        let dest = cacheURL(id: currentId, ext: extOf(remote.absoluteString))
        let targetIndex = index
        let targetId = currentId

        var req = URLRequest(url: remote)
        req.setValue(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            forHTTPHeaderField: "User-Agent"
        )
        bufferTask?.cancel()
        bufferTask = URLSession.shared.downloadTask(with: req) { [weak self] tmp, _, error in
            guard let self = self else { return }
            var saved: URL? = nil
            if let tmp = tmp, error == nil {
                try? FileManager.default.removeItem(at: dest)
                // downloadTask 的临时文件随时会被系统回收，必须立刻搬走
                if (try? FileManager.default.moveItem(at: tmp, to: dest)) != nil { saved = dest }
            }
            let failMsg = error?.localizedDescription ?? "下载音源失败"
            DispatchQueue.main.async {
                guard self.index == targetIndex, self.currentId == targetId else { return }
                self.buffering = false
                if let file = saved {
                    print("[BackgroundAudio] 缓冲完成，改本地播放 " + file.lastPathComponent)
                    self.currentRemote = nil
                    self.openPlayer(url: file, item: item, autoplay: true)
                } else {
                    self.notifyListeners("playbackError",
                        data: ["message": "播放失败：" + failMsg + "（直连报 " + reason + "）"])
                }
            }
        }
        bufferTask?.resume()
    }

    private func teardownPlayer() {
        itemStatusObs?.invalidate()
        itemStatusObs = nil
        streamLoader?.cancelAll()
        streamLoader = nil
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
