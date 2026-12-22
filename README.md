# botmux-plugin-wechat

Multi-account personal WeChat (iLink) plugin for Botmux with multimodal media download & AES-128-ECB decryption.

## Features

- **Multi-account**: Run multiple WeChat accounts concurrently, each with isolated `private/accounts/<key>/` credentials, poll cursor, dedupe ledger, `botId` binding, and `allowFrom` allowlist.
- **Multimodal inbound**: Downloads and decrypts WeChat CDN images, voice, files, and videos (`media.js`), passing `<attachments>` paths to Botmux async trigger API (`/api/trigger`).
- **Segmented replies**: Splits replies into <= 3,000-byte chunks via `ilink/bot/sendmessage`.
- **Dashboard & CLI**: Built-in QR login, pairing verify code, account enable/disable, and logout.

## Install

```bash
botmux plugin install https://github.com/ZhXiQi/botmux-plugin-wechat.git
# or locally:
botmux plugin install . --link
botmux plugin enable wechat
botmux plugin service start wechat
```

## CLI Commands

```bash
botmux wechat:status
botmux wechat:login --bot <cli_xxx>
botmux wechat:verify <code>
botmux wechat:configure --account <accountId|key> [--bot <cli_xxx>] [--allow-from id1,id2] [--enable|--disable]
botmux wechat:logout --account <accountId|key>
```

## Security & Trust Boundary

- **WeChat Account Risk**: Uses the iLink protocol (`ilinkai.weixin.qq.com`). Automated or high-frequency messaging may still trigger WeChat risk controls; using a dedicated secondary WeChat account is recommended.
- **`allowFrom` Trust Boundary**: By default (`allowFrom: []`), only the scanned `ownerUserId` can trigger the bound Botmux Agent. Any `@im.wechat` ID added to `allowFrom` can invoke the Agent with its configured workspace permissions—only add trusted users.
- **Comparison with `weixin-bridge`**: Unlike `weixin-bridge` (single-account, text-only), `botmux-plugin-wechat` supports multiple concurrent WeChat accounts and multimodal inbound media (CDN download + AES-128-ECB decryption for images, voice, files, and videos).
