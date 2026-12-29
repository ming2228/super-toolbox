Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "${PRODUCT_NAME} ${VERSION}"
OutFile "${OUTPUT}"
!ifdef SIGN_TOOL
  !uninstfinalize '"${SIGN_TOOL}" ${SIGN_ARGS} "%1"' = 0
!endif
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
SetCompressor /FINAL zlib
VIProductVersion "${NUMERIC_VERSION}"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "FileDescription" "${PRODUCT_NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "${PRODUCT_NAME}"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!ifdef DEBUG_CHANNEL
  !define OLD_ID "local.nodetools.rust.debug"
!else
  !define OLD_ID "local.nodetools.rust"
!endif
!define OLD_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${OLD_ID}"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define MUI_ICON "${ICON_PATH}"
!define MUI_UNICON "${ICON_PATH}"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_NAME}.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Function .onInit
  ${IfNot} ${RunningX64}
  Abort
  ${EndIf}
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${OLD_KEY}" "InstallLocation"
  ${EndIf}
  StrCmp $0 "" +2
  StrCpy $INSTDIR $0
FunctionEnd
Section
  ; Check custom and silent /D paths before overwriting shared CEF files.
!ifdef DEBUG_CHANNEL
  IfFileExists "$INSTDIR\Super Toolbox.exe" conflict
  IfFileExists "$INSTDIR\node-tools.exe" conflict
!else
  IfFileExists "$INSTDIR\Super Toolbox Debug.exe" conflict
!endif
  Goto install
  conflict:
    MessageBox MB_ICONSTOP|MB_OK "Choose a separate folder for ${PRODUCT_NAME}." /SD IDOK
    Abort
  install:
  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
!ifndef DEBUG_CHANNEL
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ReadRegStr $2 HKCU "${KEY}" "DisplayIcon"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${OLD_KEY}" "InstallLocation"
    ReadRegStr $2 HKCU "${OLD_KEY}" "DisplayIcon"
  ${EndIf}
  ${If} $0 == "$INSTDIR"
  ${AndIf} $2 == "$INSTDIR\node-tools.exe"
    ReadRegStr $1 HKCU "${RUN_KEY}" "Node Tools"
    ${If} $1 == '"$INSTDIR\node-tools.exe" --background'
      WriteRegStr HKCU "${RUN_KEY}" "${PRODUCT_NAME}" '"$INSTDIR\${PRODUCT_NAME}.exe" --background'
      DeleteRegValue HKCU "${RUN_KEY}" "Node Tools"
    ${EndIf}
    Delete "$SMPROGRAMS\Node Tools.lnk"
    Delete "$INSTDIR\node-tools.exe"
  ${EndIf}
!endif
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_NAME}.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_NAME}.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" ${SIZE}
  ReadRegStr $0 HKCU "${OLD_KEY}" "InstallLocation"
  ${If} $0 == "$INSTDIR"
    DeleteRegKey HKCU "${OLD_KEY}"
  ${EndIf}
SectionEnd
Section "Uninstall"
  !include "${REMOVE_LIST}"
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" 0 skip
  ReadRegStr $1 HKCU "${RUN_KEY}" "${PRODUCT_NAME}"
  ${If} $1 == '"$INSTDIR\${PRODUCT_NAME}.exe" --background'
    DeleteRegValue HKCU "${RUN_KEY}" "${PRODUCT_NAME}"
  ${EndIf}
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  DeleteRegKey HKCU "${KEY}"
  skip:
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
