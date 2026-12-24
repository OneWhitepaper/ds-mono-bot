const copy = {
  en: ['Terminal command…', 'Install', 'Repair', 'Remove', 'The command path is already in use.', 'MoMo could not change the terminal command.'],
  zh: ['终端命令…', '安装', '修复', '移除', '命令路径已被占用。', '无法更改终端命令。'],
  'zh-TW': ['終端機指令…', '安裝', '修復', '移除', '指令路徑已被占用。', '無法變更終端機指令。'],
  ja: ['ターミナルコマンド…', 'インストール', '修復', '削除', 'コマンドのパスは使用されています。', 'ターミナルコマンドを変更できませんでした。'],
  ko: ['터미널 명령…', '설치', '복구', '제거', '명령 경로가 이미 사용 중입니다.', '터미널 명령을 변경할 수 없습니다.'],
  es: ['Comando de terminal…', 'Instalar', 'Reparar', 'Quitar', 'La ruta del comando ya está en uso.', 'No se pudo cambiar el comando de terminal.'],
  fr: ['Commande de terminal…', 'Installer', 'Réparer', 'Supprimer', 'Le chemin de la commande est déjà utilisé.', 'Impossible de modifier la commande de terminal.'],
  de: ['Terminalbefehl…', 'Installieren', 'Reparieren', 'Entfernen', 'Der Befehlspfad wird bereits verwendet.', 'Der Terminalbefehl konnte nicht geändert werden.'],
}

export function linuxCliMenuItem(cli, locale, show, { cancel, ok, warn = console.warn }) {
  const [title, install, repair, remove, occupied, failed] = copy[locale] ?? copy.en
  let active = false
  const button = (label, primary = false) => ({ label, primary })
  const notice = message => show({ message, detail: cli.destination, buttons: [button(ok, true)], cancel: 0 })

  return {
    label: title,
    async click() {
      if (active) return
      active = true
      try {
        const status = await cli.status()
        if (status === 'occupied') {
          await notice(occupied)
          return
        }
        const choices = status === 'absent'
          ? [[install, cli.install]]
          : [[repair, cli.install], [remove, cli.remove]]
        const choice = await show({
          message: title,
          detail: cli.destination,
          buttons: [...choices.map(([label], index) => button(label, index === 0)), button(cancel)],
          cancel: choices.length,
        })
        await choices[choice]?.[1]()
      } catch (error) {
        warn('MoMo bot: terminal command management failed.', error?.code ?? error?.name)
        await notice(failed)
      } finally {
        active = false
      }
    },
  }
}
