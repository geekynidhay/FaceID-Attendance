!macro customInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="DOT-CMC Attendance HTTP"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="DOT-CMC Attendance HTTP" dir=in action=allow protocol=TCP localport=4000'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="DOT-CMC Attendance HTTPS"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="DOT-CMC Attendance HTTPS" dir=in action=allow protocol=TCP localport=4443'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="DOT-CMC Attendance Discovery"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="DOT-CMC Attendance Discovery" dir=in action=allow protocol=UDP localport=41234'
!macroend
