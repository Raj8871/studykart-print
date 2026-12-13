!include LogicLib.nsh

!ifndef BUILD_UNINSTALLER
  Var PrinterDialog
  Var RadioUsb
  Var RadioLan
  Var CheckAutoPrint
  Var SelectedConnectionMode
  Var SelectedAutoPrint
!endif

!macro customPageAfterChangeDir
  Page custom PrinterSetupPageCreate PrinterSetupPageLeave

  Function PrinterSetupPageCreate
    StrCpy $SelectedConnectionMode "usb"
    StrCpy $SelectedAutoPrint "true"

    !insertmacro MUI_HEADER_TEXT "Printer Mode Setup" "Choose how your printer connects to this computer."

    nsDialogs::Create 1018
    Pop $PrinterDialog
    ${If} $PrinterDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 24u "How will you connect your printer to StudyKart Print QR?"
    Pop $0

    ${NSD_CreateRadioButton} 8u 28u 95% 18u "USB Cable Printer (Connected directly to this laptop via USB)"
    Pop $RadioUsb
    ${NSD_Check} $RadioUsb

    ${NSD_CreateRadioButton} 8u 50u 95% 18u "LAN / Wi-Fi Network Printer (Connected over local network)"
    Pop $RadioLan

    ${NSD_CreateCheckbox} 8u 84u 95% 24u "Auto-Print instantly on customer QR upload (Zero admin clicks needed)"
    Pop $CheckAutoPrint
    ${NSD_Check} $CheckAutoPrint

    ${NSD_CreateLabel} 8u 114u 95% 26u "You can change these settings anytime from Printer Setup inside the app."
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function PrinterSetupPageLeave
    ${NSD_GetState} $RadioLan $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SelectedConnectionMode "lan"
    ${Else}
      StrCpy $SelectedConnectionMode "usb"
    ${EndIf}

    ${NSD_GetState} $CheckAutoPrint $1
    ${If} $1 == ${BST_CHECKED}
      StrCpy $SelectedAutoPrint "true"
    ${Else}
      StrCpy $SelectedAutoPrint "false"
    ${EndIf}
  FunctionEnd
!macroend

!macro customInstall
  ${If} $SelectedConnectionMode == ""
    StrCpy $SelectedConnectionMode "usb"
  ${EndIf}
  ${If} $SelectedAutoPrint == ""
    StrCpy $SelectedAutoPrint "true"
  ${EndIf}

  CreateDirectory "$APPDATA\StudyKart"

  ${IfNot} ${FileExists} "$APPDATA\StudyKart\config.json"
    FileOpen $2 "$APPDATA\StudyKart\config.json" w
    ${If} $2 != ""
      FileWrite $2 '{"setupCompleted":true,"shopName":"StudyKart Print QR","connectionMode":"$SelectedConnectionMode","autoPrint":$SelectedAutoPrint,"autoDelete":true,"bwPrinter":"","colorPrinter":""}'
      FileClose $2
    ${EndIf}
  ${EndIf}

  FileOpen $3 "$INSTDIR\default-config.json" w
  ${If} $3 != ""
    FileWrite $3 '{"setupCompleted":true,"shopName":"StudyKart Print QR","connectionMode":"$SelectedConnectionMode","autoPrint":$SelectedAutoPrint,"autoDelete":true,"bwPrinter":"","colorPrinter":""}'
    FileClose $3
  ${EndIf}

  nsExec::ExecToStack 'netsh advfirewall firewall delete rule name="StudyKart (Port 4721)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack 'netsh advfirewall firewall delete rule name="StudyKart Print QR (Port 4721)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack 'netsh advfirewall firewall add rule name="StudyKart Print QR (Port 4721)" dir=in action=allow protocol=TCP localport=4721 profile=any'
  Pop $0
  Pop $1
!macroend
