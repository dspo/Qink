// GrantedStore SQLite 机制层实现：小面 RAII 封装（handle/finalize RAII + 绑定参数
// prepared statements）；全部访问只触 credential 表，value 原文透传（机制层不解释
// JSON 形状——翻译归业务 auth_store）。
#include "harness/io/granted_store.h"

#include <sqlite3.h>

#include <algorithm>
#include <charconv>
#include <chrono>
#include <concepts>
#include <cstdint>
#include <format>
#include <optional>
#include <random>
#include <ranges>
#include <utility>

#include "harness/boundary/ffi.h"

namespace harness::store {

namespace {

using Sqlite3Ptr = std::unique_ptr<sqlite3, int (*)(sqlite3 *)>;

[[nodiscard]] Sqlite3Ptr OpenDb(const std::string &dbPath, bool readWrite) {
    // 写打开带 CREATE（缺库自动建，含目录已存在的同目录文件）；只读打开不建。
    const int flags =
        (readWrite ? SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE : SQLITE_OPEN_READONLY) |
        SQLITE_OPEN_NOMUTEX;
    sqlite3 *raw = nullptr;
    if (sqlite3_open_v2(dbPath.c_str(), &raw, flags, nullptr) != SQLITE_OK) {
        // 开失败不透出 errmsg：调用方以「库不可开」语义分派（读 = 空条目，写 = 报错）。
        sqlite3_close(raw);
        return {nullptr, sqlite3_close};
    }
    return {raw, sqlite3_close};
}

[[nodiscard]] std::expected<void, std::string> ExecSimple(sqlite3 *db, std::string_view sql) {
    char *rawError = nullptr;
    if (sqlite3_exec(db, std::string(sql).c_str(), nullptr, nullptr, &rawError) != SQLITE_OK) {
        const std::string message =
            rawError != nullptr ? std::string(rawError) : std::string("sqlite3_exec failed");
        sqlite3_free(rawError);
        return std::unexpected(std::format("granted store: {}", message));
    }
    return {};
}

// 单行文本查询（首列）；无行 → nullopt（与错误区分）。
[[nodiscard]] std::expected<std::optional<std::string>, std::string> QueryText(
    sqlite3 *db, const char *sql, const std::string &bind1) {
    sqlite3_stmt *rawStmt = nullptr;
    if (sqlite3_prepare_v2(db, sql, -1, &rawStmt, nullptr) != SQLITE_OK) {
        return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db)));
    }
    const std::unique_ptr<sqlite3_stmt, int (*)(sqlite3_stmt *)> stmt(rawStmt, sqlite3_finalize);
    if (sqlite3_bind_text(stmt.get(), 1, bind1.c_str(), -1, SQLITE_TRANSIENT) != SQLITE_OK) {
        return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db)));
    }
    const int step = sqlite3_step(stmt.get());
    if (step == SQLITE_ROW) {
        const auto *text = sqlite3_column_text(stmt.get(), 0);
        return std::optional<std::string>(
            text != nullptr ? std::string(boundary::ffi::charsOf(text)) : std::string());
    }
    if (step == SQLITE_DONE) return std::optional<std::string>();
    return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db)));
}

/** 表存在判定（missing 表按空库处理，不视为错误）。 */
// 建表（上游 drizzle schema 同构；幂等——已存在则 no-op）。时间戳毫秒（上游
// Timestamps = Date.now()）。
[[nodiscard]] std::expected<void, std::string> EnsureCredentialTable(sqlite3 *db) {
    static constexpr char kSql[] =
        "CREATE TABLE IF NOT EXISTS credential ("
        "id text PRIMARY KEY,"
        "integration_id text,"
        "label text NOT NULL,"
        "value text NOT NULL,"
        "connector_id text,"
        "method_id text,"
        "active integer,"
        "time_created integer NOT NULL,"
        "time_updated integer NOT NULL)";
    return ExecSimple(db, kSql);
}

[[nodiscard]] std::expected<bool, std::string> CredentialTableExists(sqlite3 *db) {
    static constexpr char kSql[] =
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential' LIMIT 1";
    sqlite3_stmt *rawStmt = nullptr;
    if (sqlite3_prepare_v2(db, kSql, -1, &rawStmt, nullptr) != SQLITE_OK) {
        return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db)));
    }
    const std::unique_ptr<sqlite3_stmt, int (*)(sqlite3_stmt *)> stmt(rawStmt, sqlite3_finalize);
    const int step = sqlite3_step(stmt.get());
    if (step == SQLITE_ROW) return true;
    if (step == SQLITE_DONE) return false;
    return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db)));
}

[[nodiscard]] std::int64_t NowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

/** 新铸行 id（上游形状 "cred_"+可排序后缀；此处随机 hex 保证唯一性即可）。 */
[[nodiscard]] std::string MintRowId() {
    static constexpr char kHex[] = "0123456789abcdef";
    const std::int64_t stamp = NowMs();
    std::string out = "cred_";
    out.reserve(out.size() + 20);
    for (int shift = 60; shift >= 0; shift -= 4) {
        out.push_back(kHex[static_cast<std::size_t>((stamp >> shift) & 0xF)]);
    }
    std::random_device device;
    const std::uint64_t salt = (static_cast<std::uint64_t>(device()) << 32) | device();
    for (int shift = 28; shift >= 0; shift -= 4) {
        out.push_back(kHex[static_cast<std::size_t>((salt >> shift) & 0xF)]);
    }
    return out;
}

[[nodiscard]] bool IsJsonObjectText(std::string_view text) {
    const std::size_t first = text.find_first_not_of(" \t\r\n");
    return first != std::string_view::npos && text[first] == '{';
}

/** 绑定 text 参数（SQLITE_TRANSIENT 让 sqlite 自管副本）。 */
int BindText(sqlite3_stmt *stmt, int index, const std::string &value) {
    return sqlite3_bind_text(stmt, index, value.c_str(), -1, SQLITE_TRANSIENT);
}

}  // namespace

bool ValidKey(std::string_view key) {
    if (key.empty() || key.size() > 128) return false;
    return std::ranges::all_of(key, [](char ch) {
        return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
               ch == '_' || ch == '.' || ch == '-';
    });
}

std::expected<std::string, std::string> ReadEntry(const std::string &dbPath,
                                                  const std::string &key) {
    if (!ValidKey(key)) {
        return std::unexpected(std::format("granted store: invalid key '{}'", key));
    }
    const Sqlite3Ptr db = OpenDb(dbPath, false);
    if (db == nullptr) {
        // 库不可开（缺失/权限）：空条目——机器上没有 opencode 登录即无凭证，非错误。
        return std::string();
    }
    if (std::expected<void, std::string> guard = ExecSimple(db.get(), "PRAGMA busy_timeout = 500");
        !guard) {
        return std::unexpected(guard.error());
    }
    const std::expected<bool, std::string> exists = CredentialTableExists(db.get());
    if (!exists) return std::unexpected(exists.error());
    if (!*exists) return std::string();
    // active 行优先（并列按 time_created 最新），无 active 取 time_created 最新。
    static constexpr char kSql[] =
        "SELECT value FROM credential WHERE integration_id = ?1 "
        "ORDER BY active DESC, time_created DESC, id DESC LIMIT 1";
    std::expected<std::optional<std::string>, std::string> row = QueryText(db.get(), kSql, key);
    if (!row) return std::unexpected(row.error());
    return row->value_or(std::string());
}

std::expected<void, std::string> WriteEntry(const std::string &dbPath, const std::string &key,
                                            std::string_view valueJson) {
    if (!ValidKey(key)) {
        return std::unexpected(std::format("granted store: invalid key '{}'", key));
    }
    if (!IsJsonObjectText(valueJson)) {
        return std::unexpected("granted store: value must be a JSON object");
    }
    const Sqlite3Ptr db = OpenDb(dbPath, true);
    if (db == nullptr) {
        return std::unexpected(std::format("granted store: cannot open {} for write", dbPath));
    }
    std::expected<void, std::string> guard = ExecSimple(db.get(), "PRAGMA busy_timeout = 500");
    if (!guard) return std::unexpected(guard.error());
    guard = EnsureCredentialTable(db.get());
    if (!guard) return std::unexpected(guard.error());
    guard = ExecSimple(db.get(), "BEGIN IMMEDIATE");
    if (!guard) return std::unexpected(guard.error());

    // 既有行（任意 active）取 time_created 最新：UPDATE 保留 label/active。
    static constexpr char kSelect[] =
        "SELECT id FROM credential WHERE integration_id = ?1 "
        "ORDER BY active DESC, time_created DESC, id DESC LIMIT 1";
    std::expected<std::optional<std::string>, std::string> existing =
        QueryText(db.get(), kSelect, key);
    if (!existing) {
        guard = ExecSimple(db.get(), "ROLLBACK");
        return std::unexpected(existing.error());
    }

    std::expected<void, std::string> result = std::unexpected(std::string());
    if (existing->has_value()) {
        static constexpr char kUpdate[] =
            "UPDATE credential SET value = ?1, time_updated = ?2 WHERE id = ?3";
        sqlite3_stmt *rawStmt = nullptr;
        if (sqlite3_prepare_v2(db.get(), kUpdate, -1, &rawStmt, nullptr) == SQLITE_OK) {
            const std::unique_ptr<sqlite3_stmt, int (*)(sqlite3_stmt *)> stmt(rawStmt,
                                                                              sqlite3_finalize);
            const std::int64_t now = NowMs();
            std::string stamp = std::to_string(now);
            if (BindText(stmt.get(), 1, std::string(valueJson)) == SQLITE_OK &&
                BindText(stmt.get(), 2, stamp) == SQLITE_OK &&
                BindText(stmt.get(), 3, **existing) == SQLITE_OK &&
                sqlite3_step(stmt.get()) == SQLITE_DONE) {
                result = {};
            }
        }
    } else {
        static constexpr char kDeactivate[] =
            "UPDATE credential SET active = 0 WHERE integration_id = ?1";
        sqlite3_stmt *rawDeactivate = nullptr;
        if (sqlite3_prepare_v2(db.get(), kDeactivate, -1, &rawDeactivate, nullptr) == SQLITE_OK) {
            const std::unique_ptr<sqlite3_stmt, int (*)(sqlite3_stmt *)> deactivate(
                rawDeactivate, sqlite3_finalize);
            if (BindText(deactivate.get(), 1, key) == SQLITE_OK) {
                sqlite3_step(deactivate.get());
            }
        }
        static constexpr char kInsert[] =
            "INSERT INTO credential (id, integration_id, label, value, active, time_created,"
            " time_updated) VALUES (?1, ?2, 'default', ?3, 1, ?4, ?4)";
        sqlite3_stmt *rawStmt = nullptr;
        if (sqlite3_prepare_v2(db.get(), kInsert, -1, &rawStmt, nullptr) == SQLITE_OK) {
            const std::unique_ptr<sqlite3_stmt, int (*)(sqlite3_stmt *)> stmt(rawStmt,
                                                                              sqlite3_finalize);
            const std::int64_t now = NowMs();
            const std::string stamp = std::to_string(now);
            const std::string rowId = MintRowId();
            if (BindText(stmt.get(), 1, rowId) == SQLITE_OK &&
                BindText(stmt.get(), 2, key) == SQLITE_OK &&
                BindText(stmt.get(), 3, std::string(valueJson)) == SQLITE_OK &&
                BindText(stmt.get(), 4, stamp) == SQLITE_OK &&
                sqlite3_step(stmt.get()) == SQLITE_DONE) {
                result = {};
            }
        }
    }
    if (!result) {
        guard = ExecSimple(db.get(), "ROLLBACK");
        return std::unexpected(std::format("granted store: {}", sqlite3_errmsg(db.get())));
    }
    return ExecSimple(db.get(), "COMMIT");
}

}  // namespace harness::store
