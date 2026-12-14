$  sbx --help

  Description:
    Docker Sandboxes creates isolated sandbox environments for AI agents, powered by Docker.

    Run without a command to launch interactive mode, or pass a command for CLI usage.

  Usage:
    sbx COMMAND

  Sandbox Commands:
    attach      Attach to a cloud sandbox, starting it first if it is stopped
    cp          Copy files or directories between a sandbox and the host
    create      Create a sandbox for an agent
    exec        Execute a command inside a sandbox
    inspect     Show details for a sandbox
    ls          List sandboxes
    move        Move a sandbox between local and cloud
    port        Manage sandbox port publishing
    prune       Remove all stopped sandboxes
    rm          Remove one or more sandboxes
    run         Run an agent in a sandbox
    stop        Stop one or more sandboxes without removing them
    ttl         Show or extend a cloud sandbox's TTL

  Management Commands:
    daemon      Manage sandboxd daemon
    df          Show runtime disk usage
    diagnose    Diagnose common issues with your sbx installation
    mcp         Manage MCP servers
    policy      Manage sandbox policies
    reset       Reset all sandboxes and clean up state
    schedule    Manage scheduled cloud sandbox runs (cloud-only)
    secret      Manage stored secrets
    settings    Manage Docker Sandboxes settings
    template    Manage sandbox templates
    tui         Open the interactive TUI dashboard
    volume      Manage persistent volumes (cloud-only)

  Experimental Commands:
    env         (Experimental) Manage sandboxes declaratively from an sbxenv.yaml file
    kit         (Experimental) Manage kit artifacts
    setup       (Experimental) Detect host configuration and prepare Docker Sandboxes
    skills      (Experimental) Manage skills available in sandboxes

  Other Commands:
    completion  Generate the autocompletion script for the specified shell
    help        Help about any command
    login       Sign in to Docker
    logout      Stop running local sandboxes and sign out of Docker
    version     Show Docker Sandboxes version information

  Flags:
        --cloud      Dispatch to Docker Cloud Sandboxes API instead of local sandboxd (supported by a growing set of verbs — run 'sbx --cloud --help' for the current list)
    -D, --debug      Enable debug logging
    -h, --help       help for sbx
        --no-input   Never prompt; commands that need an answer fail with the command to run instead
        --version    Show version information

  Use "sbx COMMAND --help" for more information about a command.

  For more help, see https://docs.docker.com/ai/sandboxes/


$  sbx ls

  SANDBOX                                       AGENT      STATUS                 PORTS   WORKSPACE                                    CREATED
  opencode-manager-job-outrich-da4e7aa2         opencode   ● running                      E:\my\agent-job\all jobs\job-outrich         4d
  opencode-manager-lorenzo-c27d03c4             opencode   ● running                      E:\my\agent-job\all jobs\lorenzo             1d
  opencode-manager-modera-standalone-7e3936c7   opencode   ● running                      E:\my\agent-job\all jobs\modera-standalone   6d
  opencode-manager-music-helper-672c96ae        opencode   ● running                      E:\my\agent-job\all jobs\music-helper        3h
  opencode-manager-new-test-project-cadaddd7    opencode   ● running (detached)           E:\my\agent-job\all jobs\New test project    6d
  opencode-manager-supermarkets-8538b50f        opencode   ● running                      E:\my\agent-job\all jobs\Supermarkets        2d
  opencode-manager-test-proj-e43f5d09           opencode   ● running (detached)           E:\my\agent-job\all jobs\test proj           6d
  opencode-opencode-manager                     opencode   ● running                      E:\my\opencode-manager                       6d
  opencode-test-proj                            opencode   ○ stopped                      E:\my\agent-job\all jobs\test proj           1w

$  docker ps --format "{{.Names}}"
bash: docker: command not found


===========
$  sbx inspect opencode-manager-lorenzo-c27d03c4


    Name:                    opencode-manager-lorenzo-c27d03c4
    Agent:                   opencode
    Kits:                    docker.io/sbx/opencode@sha256:e93583dbc3842fec0e1cdb64b3668b2c0f28e54b40af7acf5618289ee76161f1
    State:                   running (1d)
    Created with:            v0.54.0
    CPUs:                    auto
    Memory:                  auto
    Image:                   sandbox-kit-assembled:5569930d0830815a
    Image digest:            sha256:e93583dbc3842fec0e1cdb64b3668b2c0f28e54b40af7acf5618289ee76161f1
    Auth mode:               none · openai
    Workspace:               E:\my\agent-job\all jobs\lorenzo
    Working directory:       /e/my/agent-job/all jobs/lorenzo
    Clone source:            -
    Network policy:          global (local policy)
    Mount policy:            allowed
    Configured host mounts:  E:\my\agent-job\all jobs\lorenzo:/e/my/agent-job/all jobs/lorenzo, C:\Users\Smetanka\AppData\Local\DockerSandboxes\sandboxes\state\agent-skills:/home/
agent/.config/opencode/skills:ro
    Proxy:                   172.17.0.18:3128
    Secrets:                 none
    MCP gateway:             configured
    MCP mode:                dynamic
    MCP servers:             none
    Ports:                   none published
    Sessions:                4
    Daemon:                  v0.54.0   uptime 4d

====

$  sbx inspect --help

  Description:
    Show a human-readable summary of a sandbox: its agent, kits, state, auth mode, workspace and mounts, network policy, secrets, published ports, and active sessions.

    With --cloud, SANDBOX is the cloud sandbox ID (sbx_*) or name from
    "sbx --cloud ls", and the summary reports what the cloud records: template,
    sizing, timeout behavior, and the URL each published port is reached at.

  Usage:
    sbx inspect SANDBOX [flags]

  Examples:
    sbx inspect my-sandbox
    sbx inspect my-sandbox --format json

    sbx --cloud inspect my-sandbox
    sbx --cloud inspect my-sandbox --format json

  Flags:
        --format string   Output format: table, json or yaml
    -h, --help            help for inspect
        --json            Output in JSON format

  Global Flags:
        --cloud      Dispatch to Docker Cloud Sandboxes API instead of local sandboxd (supported by a growing set of verbs — run 'sbx --cloud --help' for the current list)
    -D, --debug      Enable debug logging
        --no-input   Never prompt; commands that need an answer fail with the command to run instead



====

$ sbx df

  TYPE            TOTAL   ACTIVE   SIZE      RECLAIMABLE
  Images          11      7        unknown   unknown
  Containers      9       8        7.963GB   127.9MB (2%)
  Local Volumes   9       9        111.1MB   0B (0%)

