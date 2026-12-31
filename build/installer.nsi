; Self-contained single-pass NSIS installer for Wirecut (Windows x64)
; Compiles natively via makensis on Linux, macOS, and Windows without Wine.

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

Name "${PRODUCT_NAME}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"
InstallDirRegKey HKCU "Software\${APP_ID}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails nevershow
ShowUninstDetails nevershow

!define UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"
!define UNINSTALL_EXE "Uninstall ${PRODUCT_FILENAME}.exe"
!define APP_EXE "${PRODUCT_FILENAME}.exe"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${PRODUCT_NAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "${PRODUCT_NAME} requires 64-bit Windows."
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

Section "Install" SecInstall
  SetShellVarContext current
  InitPluginsDir

  ; Ensure any running instance exits before overwriting files
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /IM "${APP_EXE}" /T'
  Pop $0
  Pop $1
  ClearErrors
  Sleep 600

  SetOutPath "$INSTDIR"

  ; Embed pre-compressed 7z payload without double-compressing
  SetCompress off
  File "/oname=$PLUGINSDIR\app-64.7z" "${APP_64}"
  SetCompress auto

  ; Nsis7z::Extract extracts into $OUTDIR and does not push a return code onto the stack
  ClearErrors
  Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
  Delete "$PLUGINSDIR\app-64.7z"
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    MessageBox MB_OK|MB_ICONSTOP "Failed to extract ${PRODUCT_NAME} files to $INSTDIR."
    Abort
  ${EndIf}

  ; Generate native Windows uninstaller
  WriteUninstaller "$INSTDIR\${UNINSTALL_EXE}"

  ; Create Start Menu and Desktop shortcuts
  CreateShortcut "$SMPROGRAMS\${SHORTCUT_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; Register install location and Add/Remove Programs entry
  WriteRegStr HKCU "Software\${APP_ID}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "${UNINSTALL_DISPLAY_NAME}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "Publisher" "${COMPANY_NAME}"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALL_EXE}"'
  WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALL_EXE}" /S'
  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoRepair" 1
  !ifdef ESTIMATED_SIZE
    WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "EstimatedSize" ${ESTIMATED_SIZE}
  !endif
SectionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Uninstall"
  SetShellVarContext current

  ; Close Wirecut if running
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /IM "${APP_EXE}" /T /F'
  Pop $0
  Pop $1
  Sleep 500

  ; Remove shortcuts
  Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"

  ; Remove registry keys
  DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"
  DeleteRegKey HKCU "Software\${APP_ID}"

  ; Remove installation directory (preserves user data in %APPDATA%\Wirecut)
  RMDir /r "$INSTDIR"
SectionEnd
