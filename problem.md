Smetanka@DESKTOP-0D6RB38 MINGW64 /e/my/opencode-manager (master)
$ sbx exec opencode-opencode-manager free -h
               total        used        free      shared  buff/cache   available
Mem:            15Gi       1.1Gi        14Gi       100Ki       437Mi        14Gi
Swap:             0B          0B          0B

Smetanka@DESKTOP-0D6RB38 MINGW64 /e/my/opencode-manager (master)
$ sbx exec opencode-opencode-manager top -b -n 1 | head -n 15
top - 09:52:41 up 2 days, 13:36,  0 users,  load average: 0.98, 0.63, 0.63
Tasks:   8 total,   1 running,   7 sleeping,   0 stopped,   0 zombie
%Cpu(s):  0.0 us,  1.1 sy,  0.0 ni, 98.4 id,  0.5 wa,  0.0 hi,  0.0 si,  0.0 st
MiB Mem :  16048.0 total,  14805.2 free,    941.0 used,    451.1 buff/cache
MiB Swap:      0.0 total,      0.0 free,      0.0 used.  15107.1 avail Mem

    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND
    282 agent     20   0   11.0g 309572  74612 S   9.1   1.9  35:56.99 opencode
      1 agent     20   0    2680   1856   1744 S   0.0   0.0   0:00.04 sh
      2 agent     20   0    3020   1808   1696 S   0.0   0.0   0:00.00 sleep
     19 root      20   0 2398628  93984  67432 S   0.0   0.6   0:42.24 dockerd
     39 root      20   0 2266604  44620  30860 S   0.0   0.3   2:50.85 contain+
    300 agent     20   0 7942928 444696  99576 S   0.0   2.7  33:00.09 opencode
    522 agent     20   0 2276344  28724   3560 S   0.0   0.2   0:11.50 opencod+
 156719 agent     20   0    7696   5056   3048 R   0.0   0.0   0:00.02 top
