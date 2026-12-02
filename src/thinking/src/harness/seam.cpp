// Capability seam 注册表的类型擦除存储。接口与线程安全契约见 seam.h。
#include "harness/seam.h"

namespace harness::seam {

CapabilitySeamRegistry& CapabilitySeamRegistry::Instance() {
    // 函数局部 static：首次调用线程安全；进程退出时随静态析构释放 provider。
    static CapabilitySeamRegistry instance;
    return instance;
}

std::shared_ptr<void> CapabilitySeamRegistry::ResolveErased(std::type_index key) const {
    std::scoped_lock lk(mu_);
    const auto it = slots_.find(key);
    return it == slots_.end() ? std::shared_ptr<void>{} : it->second.provider;
}

std::shared_ptr<void> CapabilitySeamRegistry::InstallErased(std::type_index key,
                                                            std::string_view name,
                                                            std::shared_ptr<void> provider) {
    std::scoped_lock lk(mu_);
    Slot& slot = slots_[key];
    if (slot.provider == nullptr) slot.name.assign(name);  // 首次安装记录 seam 诊断名
    return std::exchange(slot.provider, std::move(provider));
}

bool CapabilitySeamRegistry::InstallIfAbsentErased(std::type_index key, std::string_view name,
                                                   const std::shared_ptr<void>& provider) {
    std::scoped_lock lk(mu_);
    const auto it = slots_.find(key);
    if (it != slots_.end() && it->second.provider != nullptr) return false;
    slots_[key] = Slot{.name = std::string(name), .provider = provider};
    return true;
}

bool CapabilitySeamRegistry::HasProviderErased(std::type_index key) const {
    std::scoped_lock lk(mu_);
    const auto it = slots_.find(key);
    return it != slots_.end() && it->second.provider != nullptr;
}

std::string CapabilitySeamRegistry::NameOfErased(std::type_index key) const {
    std::scoped_lock lk(mu_);
    const auto it = slots_.find(key);
    return it == slots_.end() ? std::string{} : it->second.name;
}

}  // namespace harness::seam