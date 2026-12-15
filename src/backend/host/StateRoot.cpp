#include "StateRoot.h"

#include <QDir>
#include <QStandardPaths>

namespace steer::host {

QString stateRoot()
{
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

} // namespace steer::host
