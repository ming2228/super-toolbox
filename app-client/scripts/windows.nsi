Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "Super Toolbox ${VERSION}"
OutFile "${OUTPUT}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Super Toolbox"
SetCompressor /FINAL zlib
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Super Toolbox"
VIAddVersionKey "FileDescription" "Super Toolbox Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Super Toolbox"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\local.nodetools.rust"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define MUI_ICON "${ICON_PATH}"
!define MUI_UNICON "${ICON_PATH}"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Super Toolbox.exe"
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
  StrCmp $0 "" +2
  StrCpy $INSTDIR $0
FunctionEnd
Section
  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ReadRegStr $2 HKCU "${KEY}" "DisplayIcon"
  ${If} $0 == "$INSTDIR"
  ${AndIf} $2 == "$INSTDIR\node-tools.exe"
    ReadRegStr $1 HKCU "${RUN_KEY}" "Node Tools"
    ${If} $1 == '"$INSTDIR\node-tools.exe" --background'
      WriteRegStr HKCU "${RUN_KEY}" "Super Toolbox" '"$INSTDIR\Super Toolbox.exe" --background'
      DeleteRegValue HKCU "${RUN_KEY}" "Node Tools"
    ${EndIf}
    Delete "$SMPROGRAMS\Node Tools.lnk"
    Delete "$INSTDIR\node-tools.exe"
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\Super Toolbox.lnk" "$INSTDIR\Super Toolbox.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Super Toolbox"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Super Toolbox.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" ${SIZE}
SectionEnd
Section "Uninstall"
  !include "${REMOVE_LIST}"
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" 0 skip
  ReadRegStr $1 HKCU "${RUN_KEY}" "Super Toolbox"
  ${If} $1 == '"$INSTDIR\Super Toolbox.exe" --background'
    DeleteRegValue HKCU "${RUN_KEY}" "Super Toolbox"
  ${EndIf}
  Delete "$SMPROGRAMS\Super Toolbox.lnk"
  DeleteRegKey HKCU "${KEY}"
  skip:
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
