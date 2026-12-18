# release-local 测试密钥

这里只放本地开发/自动化测试使用的 Ed25519 测试密钥：

- `dev-signing-key.pem`：PKCS8 PEM 私钥，**不是正式发布密钥**；
- `dev-public-key.b64`：对应 32 字节 raw 公钥的 Base64，编译注入到应用默认构建。

正式发布必须通过 `STEER_UPDATE_SIGNING_KEY` 或 `script/local-release publish --key`
提供自己的私钥，并在构建应用时用 `STEER_UPDATE_PUBLIC_KEY_B64` 覆盖公钥；
切勿把正式私钥提交进仓库。
