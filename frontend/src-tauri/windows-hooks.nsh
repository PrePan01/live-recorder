; Runs for both the interactive installer and /UPDATE, before /R launches the UI.
!macro NSIS_HOOK_POSTINSTALL
  Push $0
  Push $1
  DetailPrint "Verifying Live Recorder installation..."
  ClearErrors
  FileOpen $0 "$INSTDIR\${MAINBINARYNAME}.exe" a
  IfErrors lr_install_failed
  System::Call 'kernel32::FlushFileBuffers(p r0) i.r1'
  FileClose $0
  StrCmp $1 0 lr_install_failed
  ClearErrors
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --lr-verify-install' $1
  IfErrors lr_install_failed
  StrCmp $1 0 lr_install_ok
  lr_install_failed:
    MessageBox MB_OK|MB_ICONSTOP "Live Recorder 安装文件写入或校验失败。请检查磁盘空间和安装目录权限后重新安装。" /SD IDOK
    SetErrorLevel 1
    Quit
  lr_install_ok:
  Pop $1
  Pop $0
!macroend
