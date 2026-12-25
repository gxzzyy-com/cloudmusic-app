# cloudmusic-app

云端音乐手机端（Capacitor 7 壳 + H5 界面 + 原生后台播放）。这个仓库只用来云端编译 iOS 包，源码包在流水线里下载（`SOURCE_URL`），仓库不存二进制。

## 出未签名 IPA（两条路）

1. **GitHub Actions**：`.github/workflows/ios-unsigned-ipa.yml`，macOS runner，成功后自动发到 Release。
   - 注意：2026 年 11 月起 GitHub 免费 macOS 机器容量紧张，常有排队 15 分钟后报 `job was not acquired by Runner`，这是平台容量问题，不是配置问题。
2. **Codemagic**（免费 250 分钟/月，机器池独立，更容易排到）：`codemagic.yaml`，连上本仓库选 `ios-unsigned` 工作流即可，产物在 Artifacts。

未签名 IPA 不能直接装，用 Sideloadly / AltStore 用自己的 Apple ID 重签后安装（免费账号 7 天有效）。

## 版本

手机端 1.3.1（`versionCode 4`），iOS `MARKETING_VERSION 1.3.1`。
