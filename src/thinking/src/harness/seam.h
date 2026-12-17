// Capability seam 三元组（M17）：Service Definition / Service Provider / Consumer 的
// 通用机制。
//
// - Service Definition = 纯抽象接口（如 ExecutionWorld）。接口类型本身即 seam 的身份：
//   一个接口对应进程内一条 seam。
// - Service Provider = 接口的可替换实现（如 LocalExecutionWorld），进程内以 shared_ptr
//   持有；一个 seam 同一时刻只有一个 active provider。
// - Consumer = engine:* 绑定 / 工具；每次操作 Resolve 当前 active provider 并委派，
//   从而支持宿主在运行期整体替换执行世界（如 Steer 远程 provider）。
//
// 注册表是进程级单例：active provider 对全部 Worker 可见（fs/process 机制无会话状态，
// 多 Worker 共享同一 provider 是安全的）。线程安全：
//  - Instance() 的惰性构造由 C++ magic static 保证线程安全；Install / InstallIfAbsent /
//    Resolve 由注册表内部互斥量串行化。
//  - Resolve 返回 shared_ptr 快照：并发 Install 只影响「之后」的解析结果；已取得的
//    provider 由快照延命，绝不会在消费者调用中途被析构（旧 provider 在最后一个使用者
//    释放后销毁）。因此替换 provider 不会打断在途操作。
//  - Provider 实现本身须线程安全：同一实例会被多个 Worker / 后台 exec 线程并发调用。
#pragma once

#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <typeindex>
#include <unordered_map>
#include <utility>

namespace harness::seam {

// 进程级 seam 注册表：按 Service（接口）类型保存 active provider，名字仅用于诊断。
class CapabilitySeamRegistry {
public:
    static CapabilitySeamRegistry &Instance();

    CapabilitySeamRegistry(const CapabilitySeamRegistry &) = delete;
    CapabilitySeamRegistry &operator=(const CapabilitySeamRegistry &) = delete;

    // 安装 / 替换 active provider，返回被替换的旧 provider（首次安装返回空）。
    // provider 为空是宿主编程错误：按无操作处理（保留现有 provider）并返回其快照，
    // 避免一次误调用把 seam 置于不可解析状态。
    template <class Service>
    [[nodiscard]] std::shared_ptr<Service> Install(std::string_view name,
                                                   std::shared_ptr<Service> provider) {
        if (!provider) return Resolve<Service>();
        return std::static_pointer_cast<Service>(
            InstallErased(std::type_index(typeid(Service)), name, std::move(provider)));
    }

    // 仅当该 seam 尚无 active provider 时安装（默认 provider 的 boot 安装点：
    // 不覆盖宿主已装配的 provider）。返回是否由本次调用安装。
    template <class Service>
    bool InstallIfAbsent(std::string_view name, const std::shared_ptr<Service> &provider) {
        if (!provider) return false;
        return InstallIfAbsentErased(std::type_index(typeid(Service)), name, provider);
    }

    // 解析 active provider；未安装返回空 shared_ptr。
    template <class Service>
    [[nodiscard]] std::shared_ptr<Service> Resolve() const {
        return std::static_pointer_cast<Service>(ResolveErased(std::type_index(typeid(Service))));
    }

    template <class Service>
    [[nodiscard]] bool HasProvider() const {
        return HasProviderErased(std::type_index(typeid(Service)));
    }

    // seam 诊断名（首次安装时记录）；未安装返回空。
    template <class Service>
    [[nodiscard]] std::string NameOf() const {
        return NameOfErased(std::type_index(typeid(Service)));
    }

private:
    CapabilitySeamRegistry() = default;

    struct Slot {
        std::string name;                // seam 诊断名（首次安装时记录）
        std::shared_ptr<void> provider;  // 类型擦除的 active provider
    };

    // 类型擦除底层：键 = Service 的 type_index，值 = shared_ptr<void> + 诊断名。
    [[nodiscard]] std::shared_ptr<void> ResolveErased(std::type_index key) const;
    [[nodiscard]] std::shared_ptr<void> InstallErased(std::type_index key, std::string_view name,
                                                      std::shared_ptr<void> provider);
    bool InstallIfAbsentErased(std::type_index key, std::string_view name,
                               const std::shared_ptr<void> &provider);
    [[nodiscard]] bool HasProviderErased(std::type_index key) const;
    [[nodiscard]] std::string NameOfErased(std::type_index key) const;

    mutable std::mutex mu_;
    std::unordered_map<std::type_index, Slot> slots_;
};

// 强类型 seam 句柄：把「接口类型 + 诊断名」绑定成一个轻量常量对象。
// 用法：
//   inline constexpr seam::Seam<ExecutionWorld> kExecutionWorld{"execution-world"};
//   kExecutionWorld.Install(provider);      // Provider 侧
//   kExecutionWorld.Resolve()->ReadFile(..) // Consumer 侧
template <class Service>
class Seam {
public:
    explicit constexpr Seam(std::string_view name) noexcept : name_(name) {}

    [[nodiscard]] constexpr std::string_view name() const noexcept { return name_; }

    [[nodiscard]] std::shared_ptr<Service> Resolve() const {
        return CapabilitySeamRegistry::Instance().Resolve<Service>();
    }

    [[nodiscard]] bool has_provider() const {
        return CapabilitySeamRegistry::Instance().HasProvider<Service>();
    }

    std::shared_ptr<Service> Install(std::shared_ptr<Service> provider) const {
        return CapabilitySeamRegistry::Instance().Install<Service>(name_, std::move(provider));
    }

    bool InstallIfAbsent(const std::shared_ptr<Service> &provider) const {
        return CapabilitySeamRegistry::Instance().InstallIfAbsent<Service>(name_, provider);
    }

private:
    std::string_view name_;
};

}  // namespace harness::seam