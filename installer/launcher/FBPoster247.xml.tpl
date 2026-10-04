<?xml version="1.0" encoding="UTF-16"?>
<!--
  FB Poster 24/7 scheduled task - template. Install-247Task.ps1 substitutes the
  tokens below and registers the result with schtasks /Create /XML.

  This file exists because `schtasks /Create` has no flag to ask Windows to WAKE
  the machine. WakeToRun and StartWhenAvailable are only reachable through an XML
  definition, and they are what lets a scheduled post survive a laptop falling
  asleep: Windows wakes for the trigger, the launcher makes sure the app is up,
  and the scheduler immediately catches up anything that came due meanwhile.

  Encoding, learned by being rejected twice: declare UTF-16 and write UTF-16LE.
  A UTF-8 declaration gives "unable to switch the encodings", and a UTF-8 byte
  order mark gives "incorrect document syntax" at byte 2.

  Note for whoever edits this: an XML comment may not contain two hyphens in a
  row, so the comment terminator cannot be quoted inside its own explanation.
-->
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Date>2026-01-01T00:00:00</Date>
    <Author>__AUTHOR__</Author>
    <Description>Keeps Easy FB Poster running so scheduled videos post on time. __WAKENOTE__</Description>
    <URI>\__TASK__</URI>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>__USER__</UserId>
      <LogonType>__LOGONTYPE__</LogonType>
      <RunLevel>__RUNLEVEL__</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <!-- Laptops must not stop posting just because the charger was unplugged. -->
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <!-- If a wake was missed (powered off, asleep past the slot), run as soon as
         Windows can, rather than dropping the occurrence. -->
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>__WAKE__</WakeToRun>
    <!-- Never kill a long upload: PT0S means no time limit. -->
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <!-- The launcher exits straight away when the app is already up, and IgnoreNew
         stops an hourly wake from stacking duplicate processes meanwhile. -->
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <Priority>7</Priority>
  </Settings>
  <Triggers>
__TRIGGERS__
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>"__HIDDEN__"</Arguments>
      <WorkingDirectory>__WORKDIR__</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
