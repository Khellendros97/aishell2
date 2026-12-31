/**
 * 共享数据模型 —— 与 Rust store.rs 的 serde camelCase 严格对齐，字段名以 .proto/shared/mock.js 为准。
 * 修改任何字段名都必须同步 Rust 侧。
 */
/** Python SDK 导入成功后的配置变更事件，与 Rust ai_actions.rs ConfigChanged 对齐。 */
export interface ConfigChanged {
  kind: 'project' | 'commands' | 'skill' | 'note';
  projectId: string | null;
}

export interface LlmConfig {
  modelId: string;
  baseUrl: string;
  /** v4 系列思考档位；旧配置的 medium 后端已兼容映射为 low */
  effort: 'low' | 'high' | 'max';
  /** 输入模式（多选，至少「文本」）：勾选「图片」才允许发送图片附件；旧配置由后端按模型 id 推导补齐 */
  inputModes: Array<'text' | 'image'>;
}

/** 联网搜索提供商；deepseek 复用模型 API Key，brave 需单独配置 Key。 */
export type SearchProvider = 'deepseek' | 'brave';

export interface SearchConfig {
  enabled: boolean;
  /** 搜索提供商；旧配置无此字段时后端按 deepseek 处理 */
  provider: SearchProvider;
}

export interface Settings {
  workspaceDir: string | null;
  llm: LlmConfig;
  /** 联网搜索配置；旧配置无此字段时按关闭处理 */
  search: SearchConfig;
  theme: Theme;
  /** 自动切换 AI 工作区域：开启后 AI 输入框显示固定工作区域标签，随激活终端自动切换；旧配置无此字段按开启 */
  autoSwitchAiWorkdir: boolean;
  /** 欢迎页项目视图；旧配置无此字段按卡片视图 */
  projectView: 'card' | 'list';
  /** 审批模式（智能审批/全部审批）；旧配置无此字段按智能审批 */
  approvalMode: 'smart' | 'all';
  /** 自动备份远程文件：开启后 AI 会话第一次修改某远程文件前保存原始快照（会话级暂存区）；旧配置无此字段按开启 */
  autoBackupRemoteFiles: boolean;
  /** 服务器紧凑布局：开启后工作台侧栏服务器卡片默认折叠（仅图标/名称/IP），点击展开；旧配置无此字段按关闭 */
  compactServerList: boolean;
  /** 工作台菜单栏默认打开项（设置-外观；旧配置按 explorer 保持原行为） */
  sidebarDefault: 'collapsed' | 'dashboard' | 'explorer' | 'servers';
  /** AIShell 启动时自动恢复上次 enabled 的 SSH 隧道；关闭后退出时自动禁用所有隧道；旧配置无此字段按开启 */
  tunnelAutoStart: boolean;
  /** AI 助手系统通知：等待审批、ask/confirm 提问、任务完成时发系统通知（仅窗口未聚焦时）；旧配置无此字段按开启 */
  notifyAi: boolean;
  /** 耗时操作系统通知：上传/下载/备份/暂存目录等超过 30 秒的操作完成时发系统通知（仅窗口未聚焦时）；旧配置无此字段按开启 */
  notifyLongTasks: boolean;
  /** 自动录制终端：开启后每个终端会话建立时自动开始录制日志（可手动停止）；旧配置无此字段按关闭 */
  autoRecordTerminal: boolean;
  /** 默认展开历史命令：新建终端时默认展开右侧历史命令抽屉；旧配置无此字段按关闭 */
  defaultExpandHistory: boolean;
  /** 全局记录本地/SSH 单行命令并提供历史补全；旧配置无此字段按开启 */
  commandHistoryEnabled: boolean;
  /** 终端关闭前执行命令：关闭终端标签/重连会话或退出程序时先向终端发送该命令（如 exit），空串不执行；旧配置无此字段按空串 */
  terminalCloseCommand: string;
  /** 终端字体（设置-外观）：CSS font-family，空串使用默认字体栈；旧配置无此字段按空串 */
  terminalFontFamily: string;
  /** 终端字体大小（px，8–32，默认 13）；旧配置无此字段按 13 */
  terminalFontSize: number;
  /** 文件打开方式（双击 explorer/SFTP 文件时生效）；旧配置无此字段按内置编辑器优先 */
  fileOpenMode: 'editor-first' | 'system-first' | 'explorer' | 'ask';
  /** 关闭窗口时最小化到托盘：开启后点关闭按钮隐藏到系统托盘（终端/AI 会话继续运行）；旧配置无此字段按关闭 */
  closeToTray: boolean;
}

/** 全局命令历史来源；与 Rust command_history.rs 的 kind 字符串对齐。 */
export type CommandHistoryKind = 'local' | 'ssh';

/** 全局命令历史条目（独立 command-history.json，不随 get_state 全量返回）。 */
export interface CommandHistoryEntry {
  command: string;
  lastUsedAt: number;
  useCount: number;
  kind: CommandHistoryKind;
}

/** MCP 服务全局配置（AppState 顶层字段）—— 与 store.rs McpServiceConfig serde camelCase 对齐。
 *  port 为回环监听端口（仅 127.0.0.1，不做局域网暴露）；旧配置无此字段按默认 8945。 */
export interface McpServiceConfig {
  port: number;
}

/** MCP 单项功能开关（每服务器独立；默认全关，不扩大权限）—— 与 store.rs McpFeatures serde camelCase 对齐。
 *  服务器 locked 时无论开关如何，所有 MCP 工具调用一律拒绝（与 AI 锁同语义）。 */
export interface McpFeatures {
  /** SFTP 目录查询（sftp_list 工具） */
  sftpList: boolean;
  /** SFTP 上传（sftp_upload 工具，本地源限于 MCP 传输目录） */
  sftpUpload: boolean;
  /** SFTP 下载（sftp_download 工具，落地限于 MCP 传输目录） */
  sftpDownload: boolean;
  /** SFTP 重命名/移动（sftp_rename 工具） */
  sftpRename: boolean;
  /** SFTP 删除（sftp_delete 工具，目录递归删除） */
  sftpDelete: boolean;
  /** 远程文件读取（read_file 工具，>5MB/二进制拒绝） */
  fileRead: boolean;
  /** 远程文件写入（write_file 工具，整体覆写，支持冲突检测） */
  fileWrite: boolean;
  /** 远程文件编辑（edit_file 工具，oldText→newText 精确替换） */
  fileEdit: boolean;
  /** 执行远程命令（exec_command 工具，不经 AI 审批） */
  exec: boolean;
  /** 数据库管道查询（db_query 工具，白名单与 AI 通道一致，仅暴露启用中的连接） */
  dbQuery: boolean;
}

/** MCP 设备配置（每服务器独立）—— 与 store.rs McpDeviceConfig serde camelCase 对齐。
 *  enabled = 加入 MCP 可发现设备列表；features 为单项功能开关。 */
export interface McpDeviceConfig {
  enabled: boolean;
  features: McpFeatures;
}

/** mcp_status 返回 —— 与 mcp.rs McpStatus serde camelCase 对齐。 */
export interface McpStatus {
  running: boolean;
  port: number;
  boundPort: number | null;
  error: string | null;
  deviceCount: number;
}

/** 与 store.rs Theme serde lowercase 对齐 */
export type Theme = 'dark' | 'light';

/** 与 store.rs AuthType serde lowercase 对齐；publickey = SSH 公钥(密钥对)，keyPath 存密钥对目录 */
export type AuthType = 'password' | 'key' | 'publickey';

/** 环境变量元信息：仅暴露标识和名称，值只由后端存取系统凭据管理器。 */
export interface EnvVarInfo {
  id: string;
  name: string;
}

/** 系统凭据库条目；密码永不通过前端状态返回，password 认证只展示已保存状态。 */
export interface Credential {
  id: string;
  name: string;
  authType: AuthType;
  username: string;
  keyPath: string;
}

export type CredentialMode = 'ask' | 'update' | 'fork';

export type ServerSaveResult =
  | { status: 'saved'; server: Server }
  | { status: 'needsChoice'; credentialName: string; referenceCount: number };

/** delete_server_with_credentials 返回：deletedCredentials = 已随服务器删除的凭据名；
 *  keptCredentials = 仍被其他服务器引用而保留的凭据名（只删服务器引用，不动凭据本体） */
export interface ServerCredentialDeleteResult {
  deletedCredentials: string[];
  keptCredentials: string[];
}

export interface Server {
  id: string;
  name: string;
  host: string;
  port: number;
  authType: AuthType;
  username: string;
  keyPath: string;
  /** 关联凭据库条目；null = 未关联（新建凭据/手工填写） */
  credentialId: string | null;
  /** AI 操作锁：仅约束 AI 发起的远程动作，不影响用户手动 SSH/SFTP */
  locked: boolean;
  /** 用户置顶：在工作台服务器列表中优先展示 */
  pinned: boolean;
  /** 堡垒机开关：true = 本服务器作为跳板机，目标主机的 SSH/SFTP 连接经它转发；卡片打「堡垒机」标签 */
  isBastion: boolean;
  /** 所属堡垒机 id：非空 = 目标主机，连接时先连堡垒机再经其转发；卡片打「堡垒机:名称」标签 */
  bastionId: string | null;
  /** 用户自定义标签（搜索框 #tag 筛选用）；旧配置无此字段按空数组 */
  tags: string[];
}

export interface QuickCommand {
  id: string;
  title: string;
  command: string;
  /** 所属目录：'/' 分隔的相对路径（如 "常用/部署"），空串 = 未分类；旧数据无此字段按未分类 */
  folder: string;
  /** 全局可用：true 时所有项目的命令收藏面板与快捷指令面板可见可用；编辑/删除仍归属原项目 */
  global: boolean;
}

/** 与 store.rs AiMode serde lowercase 对齐 */
export type AiMode = 'suggest' | 'agent' | 'yolo';

export interface Project {
  id: string;
  name: string;
  path: string | null;
  serverIds: string[];
  quickCommands: QuickCommand[];
  /** 所属目录：'/' 分隔的相对路径（如 "生产环境/Web"），空串 = 未分类；旧数据无此字段按未分类 */
  folder: string;
  /** AI 助手模式；旧数据无此字段按 suggest */
  aiMode: AiMode;
  /** 是否置顶项目（欢迎页「置顶」分组展示；后端由 project_set_pinned 专门维护） */
  pinned: boolean;
}

/** AI 动作审计记录（随 assistant 消息持久化，历史只读展示） */
export interface AiActionRecord {
  toolCallId: string;
  tool: string;
  intent: string;
  summary: string;
  status: 'approved' | 'rejected' | 'succeeded' | 'failed';
  /** 环境变量申请的历史元数据；只含名称和理由，绝不持久化值或 requestId。 */
  envRequest?: { name: string; reason: string };
  /** run_command 使用的整体超时秒数；旧记录无此字段 */
  timeoutSeconds?: number;
  /** 动作开始时已生成文本长度(content 内的时序锚点,展开折叠明细时据此排序);旧记录无此字段 */
  textLen?: number;
  /** 到达序号(同一 textLen 下与工具行按到达先后排序);旧记录无此字段 */
  seq?: number;
  /** 第三方 MCP 展示名（mcp__ 与 codemode 卡展示用）；旧记录无此字段 */
  mcpServer?: string;
  /** mcp__<key>__<tool> 中的纯工具名 */
  toolShort?: string;
  /** 嵌套在 codemode 内的调用：指向外层 codemode 的 toolCallId */
  parentToolCallId?: string;
  /** 脱敏后的格式化参数 JSON（MCP 卡折叠展示用） */
  argsText?: string;
  /** MCP 工具/codemode 结果正文（脱敏、截断后） */
  mcpResult?: string;
  /** codemode 原始 JS 代码（折叠展示） */
  codemodeJs?: string;
  /** codemode 执行结束回传的内层调用摘要（嵌套卡未收齐时兜底） */
  codemodeCalls?: McpCodemodeCall[];
  /** 执行耗时毫秒（codemode 内层调用摘要提供时写入） */
  durationMs?: number;
}

/** codemode details.calls 单条内层调用摘要 */
export interface McpCodemodeCall {
  id: string;
  name: string;
  args?: string;
  status?: string;
  durationMs?: number;
  error?: string;
}

/** 第三方 MCP 服务器：环境变量 / Header 元数据（值只存 keyring，不回前端） */
export interface McpSecretMeta {
  name: string;
  hasValue: boolean;
}

export interface McpServerConfig {
  id: string;
  /** pi mcp.json 与工具前缀的稳定 key（srv + 12 hex） */
  key: string;
  name: string;
  kind: 'stdio' | 'http';
  enabled: boolean;
  /** Agent 模式下对非只读工具自动放行（默认 true）；只读工具一律放行 */
  autoApprove: boolean;
  exposure: string;
  command: string;
  args: string[];
  cwd: string;
  url: string;
  timeout: number;
  env: McpSecretMeta[];
  headers: McpSecretMeta[];
}

export interface McpSecretInput {
  name: string;
  value?: string | null;
}

export interface McpServerInput {
  id?: string | null;
  name: string;
  kind: 'stdio' | 'http';
  enabled: boolean;
  autoApprove: boolean;
  exposure: string;
  command: string;
  args: string[];
  cwd: string;
  url: string;
  timeout: number;
  env: McpSecretInput[];
  headers: McpSecretInput[];
}

export interface McpProbeCache {
  status: 'connected' | 'failed';
  tools: string[];
  error?: string | null;
  testedAtMs: number;
}

export interface McpServerItem {
  config: McpServerConfig;
  probe?: McpProbeCache | null;
}

export interface McpImportOutcome {
  imported: string[];
  errors: string[];
}

/** 非受控工具活动行记录（read/grep 等轻量工具行，随 assistant 消息持久化用于回合后折叠摘要明细） */
export interface AiToolLineRecord {
  /** 工具名（如 read、grep）；旧数据无此字段时从 label 首词推导 */
  tool?: string;
  /** 展示标签（形如 "read src/main.ts"，含工具名前缀） */
  label: string;
  /** 相邻重复折叠计数（显示为 ×N） */
  count: number;
  /** 发生时已生成文本长度（展开明细排序锚点） */
  textLen?: number;
  /** 到达序号（同一 textLen 下排序用） */
  seq?: number;
}

export interface TermSnapshot {
  id: string;
  command: string;
  content: string;
  ts: number;
}

/** 编辑器选区引用：UI 以 @文件名_起始行_结束行号 标签呈现，发送时展开为内容 */
export interface FileRef {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  ts: number;
}

/** 服务器/本地终端引用：UI 以 @remote:服务器名称 / @local 标签呈现，发送时展开为说明文本 */
export interface ServerRef {
  /** 服务器 id；null = 本地终端 */
  serverId: string | null;
  /** 服务器名称（本地终端为「本地终端」） */
  name: string;
}

/** 文件/目录路径引用：UI 以 @file:文件名 / @path:目录名 标签呈现，发送时只带路径不带内容 */
export interface PathRef {
  /** 绝对路径（正斜杠规范化） */
  path: string;
  /** true = 目录（@path: 标签）；false = 文件（@file: 标签） */
  isDir: boolean;
  /** 远端服务器 ID（SFTP 面板添加的远程引用）；本地文件/目录引用为空 */
  serverId?: string | null;
}

/** pcap 抓包查看器「添加到对话」引用：发送时展开为文件信息 + 过滤表达式 + 过滤后包摘要行 */
export interface PcapRef {
  /** 文件名（显示用） */
  name: string;
  /** 本地路径或远端路径 */
  path: string;
  /** 远端服务器 ID；本地抓包文件为空 */
  serverId?: string | null;
  /** 生成引用时的显示过滤器表达式（空 = 未过滤） */
  filter: string;
  /** 过滤后包数 / 总包数 */
  filtered: number;
  total: number;
  /** tshark 风格摘要行（No 时间 源 → 目的 协议 长度 Info；已在查看器侧截断） */
  lines: string[];
  /** 因条数上限被截掉的包数 */
  truncated: number;
}

/** 内置浏览器元素引用：UI 以 @browser:#id 或标签名 标签呈现，发送时展开为页面信息 + 元素 HTML */
export interface BrowserRef {
  /** 显示名：有 id 为 #id，否则小写标签名 */
  name: string;
  tagName: string;
  /** 元素 id（可空串） */
  elementId: string;
  /** 选中时的页面地址与标题 */
  url: string;
  title: string;
  /** 元素完整 outerHTML（注入脚本已截 20000 字符） */
  outerHTML: string;
  ts: number;
}

/** 技能引用：UI 以 @skill:名称 标签呈现，发送时展开为技能名称/来源/scope/描述（AI 可循此读取技能文件） */
export interface SkillRef {
  name: string;
  origin: 'global' | 'project';
  /** scope 标签（local/all/remote:xxx） */
  scope: string[];
  /** 一句话描述 */
  description: string;
}

/** 浏览器页面引用：UI 以 @page:页面标题 标签呈现，发送时展开页面标题与地址
 *  （页面正文由 AI 自行用 browser_read / browser_screenshot 读取） */
export interface BrowserPageRef {
  url: string;
  title: string;
  ts: number;
}

/** 笔记引用：UI 以 @note:笔记名称 标签呈现，发送时展开为笔记路径（AI 可循此读取笔记内容）。
 *  笔记为工作区全局 <workspace>/.aishell/notes 下的 markdown 文件；path 为绝对路径。 */
export interface NoteRef {
  /** 输入 chip / 历史消息引用的唯一 id */
  id: string;
  /** 笔记绝对路径 */
  path: string;
  /** 笔记显示名（label，不含 .md 扩展名） */
  name: string;
}

/** 图片附件：UI 以缩略图呈现，发送时经 ai_chat 的 images 参数（pi RPC images 字段）传给多模态模型 */
export interface ImageRef {
  id: string;
  /** local | remote | clipboard（附件来源） */
  source: 'local' | 'remote' | 'clipboard';
  name: string;
  mime: string;
  /** 后端物化副本绝对路径（ai_read_image 回读用，永不指向原图） */
  path: string;
  /** 来源原始路径（local/remote 附件保留，clipboard 无） */
  originPath?: string;
  /** remote 来源时的目标服务器 ID */
  serverId?: string | null;
  size: number;
  ts: number;
}

/** ai_attach_images 单项入参：source 标记来源（与 Rust AttachImageIn 的 serde tag 对齐） */
export type AttachImageItem =
  | { source: 'local'; path: string }
  | { source: 'remote'; serverId: string; path: string }
  | { source: 'clipboard'; name: string; data: string };

/** ai_attach_images 返回：落盘副本信息（前端补 id/source 等组成 ImageRef） */
export interface AttachedImage {
  name: string;
  mime: string;
  path: string;
  size: number;
}

/** ai_read_image 返回：data 为不带 dataURL 前缀的 base64 */
export interface ReadImageOut {
  mime: string;
  data: string;
}

/** pcap_read 返回：data 为不带 dataURL 前缀的 base64（pcap/pcapng 原始字节，前端解析） */
export interface PcapReadOut {
  data: string;
  size: number;
}

/** browser:event 事件 payload（Rust browser.rs 发射）；viewId 标记来源页面（多页面模型） */
export interface BrowserEvent {
  /** kind=favicon 时 url 为站点图标地址（页面注入脚本探测 link[rel~=icon] 的结果） */
  kind: 'url' | 'title' | 'element' | 'favicon' | 'ai-navigate' | 'new-window';
  /** 来源页面 id（Rust 侧 viewId） */
  viewId?: string;
  url?: string;
  title?: string;
  /** kind=element 时的元素引用字段（与 BrowserRef 对齐） */
  name?: string;
  tagName?: string;
  elementId?: string;
  outerHTML?: string;
  ts?: number;
}

/** browser_ensure 返回：面板重挂时恢复地址栏/标题/检查模式状态 */
export interface BrowserState {
  url: string;
  title: string;
  inspect: boolean;
  /** 站点图标地址（可能为空串/缺失；重开标签时直接复用，无需等重新探测） */
  favicon?: string;
}

/** 内置浏览器地址栏历史条目（MRU 最新在前；持久化在 aishell.json browserHistory，
 *  Rust store.rs record_browser_history 维护合并/截尾，browser_history_list 查询） */
export interface BrowserHistoryItem {
  /** 对外展示形态 URL（本地文件即 file:///），可直接作为导航输入 */
  url: string;
  /** 页面标题（导航时往往尚未加载完成，可能为空串） */
  title: string;
  /** 最近一次访问的毫秒时间戳 */
  ts: number;
}

/** 内置浏览器收藏夹条目（照 SftpFavorite 形态：url 即键无独立 id，顺序 = 添加序；
 *  前端整列表维护，browser_set_favorites 整列表覆盖写，读取走 get_state.browserFavorites） */
export interface BrowserFavorite {
  /** 对外展示形态 URL（本地文件即 file:///），可直接作为导航输入 */
  url: string;
  /** 收藏标题（默认页面标题，用户可编辑） */
  title: string;
}

export interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
  snapshots: TermSnapshot[];
  fileRefs: FileRef[];
  /** 服务器/本地终端引用（@remote:名称 / @local 标签）；旧会话为空 */
  serverRefs: ServerRef[];
  /** 文件/目录路径引用（@file:文件名 / @path:目录名 标签，发送时只带路径不带内容）；旧会话为空 */
  pathRefs: PathRef[];
  /** 内置浏览器元素引用（@browser:#id 或标签名 标签，发送时展开页面信息 + 元素 HTML）；旧会话为空 */
  browserRefs: BrowserRef[];
  /** 浏览器页面引用（@page:页面标题 标签，发送时展开页面地址与标题）；旧会话为空 */
  browserPageRefs?: BrowserPageRef[];
  /** 技能引用（@skill:名称 标签，发送时展开名/来源/scope/描述）；旧会话为空 */
  skillRefs: SkillRef[];
  /** 笔记引用（@note:名称 标签，发送时展开为笔记路径）；旧会话为空 */
  noteRefs: NoteRef[];
  /** pcap 抓包引用（@pcap:文件名 标签，发送时展开文件信息 + 过滤后包摘要）；旧会话为空 */
  pcapRefs?: PcapRef[];
  /** 图片附件（缩略图展示，发送时经 pi RPC images 字段传图）；旧会话为空 */
  imageRefs?: ImageRef[];
  /** AI 动作审计（本轮回复中工具动作的意图/目标/最终状态，不含完整输出）；旧会话为空 */
  actions: AiActionRecord[];
  /** 非受控工具活动行记录（回合结束后与动作卡一起折叠为工具摘要明细）；旧会话无此字段 */
  toolLines?: AiToolLineRecord[];
  ts: number;
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMsg[];
  /** 首条用户消息已触发自动标题；失败后也不重试，避免后续消息改写会话标题。 */
  autoTitleTriggered?: boolean;
  /** 会话已归档（归档后不出现在前端会话列表，数据仍保留）；旧配置无此字段按未归档 */
  archived?: boolean;
  /** 会话已置顶（pin）：在会话管理中切换，快捷下拉优先展示；旧配置无此字段按未置顶 */
  pinned?: boolean;
}

/** 归档对话框的目录/笔记选择器数据（notes_list 命令返回；相对路径 '/' 分隔、已排序） */
export interface NotesListing {
  dirs: string[];
  notes: string[];
}

/** session_archive 归档模式：new = 新建笔记 / update = 整合进既有笔记 / only = 仅归档不生成笔记 */
export type ArchiveMode = 'new' | 'update' | 'only';

/** ai_repair_session 会话历史修复报告（修复 pi 会话 jsonl 的孤儿/缺失工具结果配对，
 *  与 Rust ai_repair.rs 的 AiRepairReport serde camelCase 对齐） */
export interface AiRepairReport {
  /** 原文件总行数（不含空行） */
  totalLines: number;
  /** 无法解析被丢弃的行数 */
  droppedMalformed: number;
  /** 删除的孤儿工具结果数（所属 assistant 不在有效上下文内） */
  removedOrphanToolResults: number;
  /** 补齐的缺失工具结果数（合成 isError 占位结果） */
  filledMissingToolResults: number;
  /** 是否发生了任何修改（false = 文件未动，仅重启了会话进程） */
  changed: boolean;
}

/** AI 分离窗口最近一次几何（物理像素，ai_window.rs Destroyed 时写回；下次分离恢复） */
export interface AiWindowGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** ai:window-changed 事件载荷（ai_window.rs）：某项目的 AI 助手分离状态变更 */
export interface AiWindowChangedEvent {
  projectId: string;
  /** true = 已分离出独立窗口；false = 已聚合回宿主窗口 */
  detached: boolean;
  /** 聚合时独立窗口最后停留的会话（旧事件/异常路径可为空） */
  sessionId?: string | null;
}

/** 最近打开的项目（store.rs RecentProject 对齐）：欢迎页「最近打开」分类的数据源 */
export interface RecentProject {
  projectId: string;
  /** 最近一次打开时间（epoch millis） */
  openedAt: number;
}

/** sessions: projectId -> ChatSession[] */
export interface AppState {
  settings: Settings;
  servers: Server[];
  credentials: Credential[];
  projects: Project[];
  sessions: Record<string, ChatSession[]>;
  /** 项目分类目录清单（'/' 分隔相对路径，与 Project.folder 同语义；空目录也在此）；旧配置无此字段为空列表 */
  projectFolders: string[];
  /** 命令收藏分类目录清单（'/' 分隔相对路径，与 QuickCommand.folder 同语义；空目录也在此）；旧配置无此字段为空列表 */
  commandFolders: string[];
  /**
   * 各目录树展开状态：key = explorer:<projectId>（文件绝对路径数组）| welcome:projectGroups
   * （folder 值数组，空串 = 未分类）| commands:folders（同语义）；旧配置无此字段为空对象。
   */
  uiExpanded: Record<string, string[]>;
  /** SFTP 路径历史：serverId → MRU 路径列表（最新在前，最多 10 条）；旧配置无此字段为空对象 */
  sftpHistory: Record<string, string[]>;
  /** SFTP 收藏夹：serverId → 收藏条目（路径 + 标题，按添加顺序）；旧配置为纯路径数组，读取时自动迁移 */
  sftpFavorites: Record<string, SftpFavorite[]>;
  /** 服务器数据库连接（AI 受管查询通道）：serverId → 连接列表；旧配置无此字段为空对象 */
  dbConnections: Record<string, DbConnection[]>;
  /** MCP 服务全局配置（回环监听端口）；旧配置无此字段按默认 8945 */
  mcp: McpServiceConfig;
  /** MCP 设备配置：serverId → 配置（enabled = 加入 MCP 可发现设备列表 + 功能开关）；旧配置无此字段为空对象 */
  mcpDevices: Record<string, McpDeviceConfig>;
  /** 已完成内置技能播种的 workspace（规范化路径）；旧配置无此字段为空数组 */
  seededSkillWorkspaces: string[];
  /** AI 会话 trace 日志开关（命令面板 `trace on/off`）；旧配置无此字段按关闭 */
  traceEnabled: boolean;
  /** SSH 隧道配置；旧配置无此字段为空数组 */
  sshTunnels: TunnelConfig[];
  /** 内置浏览器 SOCKS5 代理配置（只作用于内置浏览器子 webview）；旧配置无此字段按未启用 */
  browserProxy: BrowserProxyConfig;
  /** 内置浏览器收藏夹（全局平铺，url 即键，按添加序）；旧配置无此字段为空数组 */
  browserFavorites: BrowserFavorite[];
  /** AI 分离窗口最近一次几何（物理像素，后端在分离窗口关闭时写回）；旧配置无此字段为 null */
  aiWindowGeometry: AiWindowGeometry | null;
  /** 最近打开的项目（MRU，最新在前，最多 30 条；欢迎页「最近打开」展示前 10）；旧配置无此字段为空数组 */
  recentProjects: RecentProject[];
  /** 服务器最近一次成功连接时间：serverId → epoch millis（服务器列表「最近访问」排序）；旧配置无此字段为空对象 */
  serverLastVisit: Record<string, number>;
}

/** AI 会话 trace 条目（trace.rs TraceEntry serde camelCase 对齐）：text 为后端已格式化的单行展示文本 */
export interface TraceEntry {
  ts: number;
  cat: string;
  text: string;
}

/** 条目的标签标注（timeline.rs TimelineTagInfo）：direct=true 直接打标，false 仅处于标签对选区内 */
export interface TimelineTagInfo {
  name: string;
  /** #rrggbb */
  color: string;
  direct: boolean;
}

/** 项目时间线条目（timeline.rs TimelineEntry serde camelCase 对齐） */
export interface TimelineEntry {
  ts: number;
  /** ssh_connect/ssh_disconnect/ssh_connect_failed/command/file_upload/file_download/ai_user/ai_assistant/ai_tool/skill */
  kind: string;
  summary: string;
  detail?: string;
  /** 搜索时回填的标签标注（直接打标/选区命中） */
  tags?: TimelineTagInfo[];
}

/** 一条时间线标签记录（timeline.rs TimelineTag；tags.jsonl 行格式） */
export interface TimelineTag {
  /** 打标时间（epoch millis） */
  ts: number;
  name: string;
  /** #rrggbb */
  color: string;
  /** 被打标事件的定位锚点 */
  anchorTs: number;
  anchorKind: string;
}

/** 时间线搜索条件（timeline.rs TimelineQuery serde camelCase 对齐；字段全可选） */
export interface TimelineQuery {
  /** 关键词：大小写不敏感子串匹配 summary+detail；`#标签名` token 按标签过滤（可多个，AND） */
  keyword?: string;
  /** 类别过滤；空/缺省 = 全部 */
  kinds?: string[];
  /** 时间段起止（epoch millis，含边界）；缺省 = 不限（全部保留期 30 天） */
  fromTs?: number;
  toTs?: number;
  /** 最多返回条数（默认 200，上限 1000） */
  limit?: number;
}

export interface FsEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

/** fs_stat 返回的单项属性快照 —— 与 fsops.rs FsStat serde camelCase 对齐。
 *  mode 为 unix 权限位（本地 Windows 为 null）；linkTarget 非符号链接为 null。 */
export interface FsStat {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
  mode: number | null;
  readonly: boolean;
  linkTarget: string | null;
}

/** sftp_write 写回结果 —— 与 sftp.rs SftpWriteResult serde camelCase 对齐。
 *  conflict=true 表示远端已被外部修改、本次未写入（actual 为远端当前属性）；
 *  conflict=false 表示已写入（actual 为落盘后属性，前端据此重建下次保存的基线）。 */
export interface SftpWriteResult {
  conflict: boolean;
  actualSize: number | null;
  actualMtime: number | null;
}

/** 数据库类型（AI 受管查询通道）—— 与 store.rs DbKind serde lowercase 对齐 */
export type DbKind = 'mysql' | 'clickhouse' | 'redis' | 'postgres';

/** 服务器数据库连接配置（AI 受管查询通道）—— 与 store.rs DbConnection serde camelCase 对齐。
 *  密码不在 JSON 中（keyring account `db:<serverId>:<connId>`）。
 *  allowedCommands 为 AI 可用命令白名单（首词，大写）；空 = 该类型默认只读集。
 *  enabled 为启用开关：禁用后 AI 不可见也不可执行（list_servers 隐藏、db_query 拒绝）。 */
export interface DbConnection {
  id: string;
  name: string;
  kind: DbKind;
  host: string;
  port: number;
  user: string;
  database: string;
  allowedCommands: string[];
  enabled: boolean;
}

/** SFTP 收藏条目 —— 与 store.rs SftpFavorite serde camelCase 对齐。
 *  title 为收藏时用户编辑的显示标题（默认取目录名称），列表按标题展示以区分同名目录（如多台服务器的 etc/log）。 */
export interface SftpFavorite {
  path: string;
  title: string;
}

/** ssh_exec 直执结果 —— 与 ssh.rs SshExecResult serde camelCase 对齐。
 *  code 为 null 表示命令超时被中断或通道未返回退出码。 */
export interface SshExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 密钥对探测结果 —— 与 ssh_keys.rs KeyPairInfo serde camelCase 对齐 */
export interface KeyPairInfo {
  name: string;
  privatePath: string;
  publicPath: string;
}

/** SSH 隧道配置 —— 与 tunnel.rs TunnelConfig serde camelCase 对齐（keyPath 之外 list 形态） */
export interface TunnelConfig {
  id: string;
  serverId: string;
  name: string;
  /** 隧道类型：local = 本地端口固定转发(-L)，dynamic = SOCKS5 动态代理(-D)。缺省 local */
  kind: 'local' | 'dynamic';
  /** 本地监听地址；默认 127.0.0.1 */
  bindAddr: string;
  localPort: number;
  /** 目标主机（远端服务器视角）；留空 = 服务器自身。dynamic 模式下无意义(保存时归零) */
  targetHost: string;
  targetPort: number;
  /** 上次启用状态：重启时自动重建 */
  enabled: boolean;
}

/** 隧道展示态 —— 与 tunnel.rs TunnelState 对齐（配置字段扁平展开 + 运行态） */
export interface TunnelState extends TunnelConfig {
  running: boolean;
  error: string | null;
}

/** 内置浏览器 SOCKS5 代理配置 —— 与 store.rs BrowserProxyConfig serde camelCase 对齐。
 *  只作用于内置浏览器子 webview(创建时注入 --proxy-server);隧道源时隧道停止会回落直连。 */
export interface BrowserProxyConfig {
  enabled: boolean;
  source: 'tunnel' | 'manual';
  tunnelId: string | null;
  host: string;
  port: number;
}

/** Xshell 会话导入结果 —— 与 Rust import_xshell_sessions 返回值 serde camelCase 对齐 */
export interface XshellImportResult {
  imported: number;
  updated: number;
  unchanged: number;
  skipped: number;
  needsAttention: number;
  /** 本次导入新建的项目数（按会话目录自动建项目；同名项目复用不计） */
  projectsCreated: number;
}

/* ---------------- Skill（与 store.rs skills 模块 serde camelCase 对齐） ---------------- */

/** Skill 来源：global = <workspace_dir>/.aishell/skills；project = <项目目录>/.aishell/skills
 *  —— 与 store.rs SkillOrigin serde lowercase 对齐 */
export type SkillOrigin = 'global' | 'project';

/** Skill 摘要 —— 与 store.rs SkillSummary serde camelCase 对齐。
 *  id 固定为 global:<name> 或 project:<projectId>:<name>；path 为 SKILL.md 规范化绝对路径。
 *  scope 缺失/空数组时后端已规范化为 ["all"]；enabled 缺失按 true。 */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  scope: string[];
  enabled: boolean;
  origin: SkillOrigin;
  path: string;
}

/** 完整 Skill 文档：content 为完整 SKILL.md 原文（编辑时原样回传，后端只重写顶层 scope） */
export interface SkillDocument {
  summary: SkillSummary;
  content: string;
}

/* ---------------- 会话级远程文件暂存（与 staging.rs serde camelCase 对齐） ---------------- */

/** 原始/当前存在状态 —— 与 staging.rs StagedState serde lowercase 对齐 */
export type StagedState = 'existing' | 'absent';

/** 暂存条目 —— 与 staging.rs StagedFile serde camelCase 对齐 */
export interface StagedFile {
  entryId: string;
  serverId: string;
  remotePath: string;
  /** 首次快照时远程状态 */
  originalState: StagedState;
  /** 快照 blob 的 sha256（原始状态为 absent 时为 null） */
  blobRef: string | null;
  size: number | null;
  mtime: number | null;
  sha256: string | null;
  stagedAt: number;
  /** 最近一次刷新时的远程状态 */
  currentState: StagedState;
  currentSize: number | null;
  currentMtime: number | null;
  currentSha256: string | null;
}

/** 文件元数据（二进制/超大文件的展示与冲突校验用） */
export interface StagingMeta {
  sha256: string | null;
  size: number | null;
  mtime: number | null;
}

/** 单侧内容读取结果：text 为可编辑文本（已脱敏）；meta 为二进制/超大元数据；absent 表示该侧不存在 */
export interface StagingContent {
  text: string | null;
  meta: StagingMeta | null;
  absent: boolean;
}

/** diff 单侧行（kind：del/add/ctx） */
export interface DiffLine {
  kind: 'del' | 'add' | 'ctx';
  text: string;
}

/** diff 元数据对比（二进制/超大时） */
export interface DiffMeta {
  snapshot: StagingMeta;
  current: StagingMeta;
}

/** staging_diff 结果：行级 diff（文本）或元数据对比（二进制/超大） */
export interface StagingDiff {
  left: DiffLine[];
  right: DiffLine[];
  meta: DiffMeta | null;
  snapshotAbsent: boolean;
  currentAbsent: boolean;
}

/** restore 冲突详情（结构化返回，前端据此弹「仍要强制还原？」） */
export interface RestoreConflict {
  currentSize: number | null;
  currentMtime: number | null;
  currentSha256: string | null;
}

/** restore 结果：restored=true 时 entry 为更新后的条目；conflict 非空表示冲突且未还原 */
export interface RestoreOutcome {
  restored: boolean;
  conflict: RestoreConflict | null;
  entry: StagedFile | null;
}

/** staging_clear 结果：removed 为「无变更已清除」的条目；kept 为仍有变更/检查失败而保留的条目 */
export interface StagingClearOutcome {
  removed: StagedFile[];
  kept: StagedFile[];
  /** 检查失败的条目说明（对应条目保留在 kept 中） */
  errors: string[];
}

/** staging_export 结果 —— 与 staging.rs StagingExportOutcome serde camelCase 对齐 */
export interface StagingExportOutcome {
  /** 成功导出的条目数 */
  exported: number;
  /** 导出后已接受清除的条目数（accept=true 时） */
  accepted: number;
  /** 失败说明（对应条目保留在暂存区） */
  errors: string[];
  /** 导出目标（本地绝对路径或远端路径；远程批量按服务器分组可能多个） */
  targets: string[];
}

/** 递归暂存目录 / 清理 / 导出的进度（staging:progress 事件；与 staging.rs StagingProgress serde camelCase 对齐） */
export interface StagingProgress {
  projectId: string;
  sessionId: string;
  /** walk = 枚举目录文件；stage = 逐个暂存文件；clear = 逐条检查暂存条目；export = 逐条导出备份；done = 操作完成（隐藏进度） */
  phase: 'walk' | 'stage' | 'clear' | 'export' | 'done';
  done: number;
  total: number;
  currentPath: string;
}

/** SFTP 传输进度（sftp:progress 事件；与 sftp.rs SftpProgress serde camelCase 对齐）。
 *  阶段：bytes = 当前文件字节进度；files = 一个文件完成；done = 整个命令结束（隐藏进度） */
export interface SftpProgress {
  taskId: string;
  serverId: string;
  direction: 'upload' | 'download';
  phase: 'bytes' | 'files' | 'done';
  /** 当前文件路径（bytes 阶段为传输中的文件） */
  current: string;
  doneBytes: number;
  totalBytes: number;
  filesDone: number;
  filesTotal: number;
  /** done 阶段携带传输是否成功（进度阶段恒为 true）；耗时操作完成通知仅在成功时发送 */
  ok?: boolean;
}

/* ---------------- 仪表盘（Rust dashboard.rs；serde camelCase 逐字段对齐） ---------------- */
/** 仪表盘组件：type 决定取用哪个载荷字段 */
export interface DashboardComponent {
  type: 'memo' | 'text' | 'table' | 'image' | 'chart';
  id: string;
  title: string;
  /** memo：备忘文本（用户可编辑，存 memo.md）；memo 同时用 columns/rows 承载顶部可编辑表格（table.json） */
  content?: string;
  /** text：markdown 文本块 */
  markdown?: string;
  /** table：列定义与行数据（只读） */
  columns?: { key: string; title: string }[];
  rows?: Record<string, unknown>[];
  /** image：base64 数据 + mime（image/png、image/svg+xml 等） */
  data?: string;
  mime?: string;
  /** chart：echarts option（折线/柱状/饼图已按需注册） */
  option?: Record<string, unknown>;
  /** memo：memo.md/table.json 的最后修改时间（unix 毫秒）。渲染是秒级的，结果要等脚本跑完
   *  才送达面板，期间用户保存的单元格不能被这次渲染的旧快照回滚——面板据此丢弃陈旧结果 */
  savedAt?: number;
}

export interface DashboardSpec {
  meta?: { refreshSeconds?: number };
  components: DashboardComponent[];
}

/** dashboard_render 命令返回；脚本失败时 spec 为 null、error 为中文原因 */
export interface DashboardRender {
  spec: DashboardSpec | null;
  error: string | null;
  refreshedAt: number;
}

/* ---------------- 第三方网站托管导入（managed_import_*） ---------------- */

/** 网站深链唤起的待处理导入请求（nonce 用于去重与确认来源） */
export interface ManagedImportIncoming {
  nonce: string;
  origin: string;
  isHttp: boolean;
  trusted: boolean;
}

/** 首配向导状态（needsWizard = !workspaceConfigured || !hasLlmApiKey） */
export interface ManagedFirstRunStatus {
  workspaceConfigured: boolean;
  hasLlmApiKey: boolean;
  needsWizard: boolean;
}

export interface ManagedImportPreviewServer {
  externalId: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key' | 'publickey';
  isBastion: boolean;
  bastionExternalId: string | null;
  tags: string[];
  status: 'new' | 'update' | 'deleted_local';
  hasSavedPassword: boolean;
  bastionName: string | null;
}

export interface ManagedImportPreviewSkill {
  externalId: string;
  name: string;
  version: string | null;
  kind: 'markdown' | 'zip';
  scope: string[];
  status: 'new' | 'update_clean' | 'conflict_local_modified' | 'conflict_existing';
}

export interface ManagedImportPreview {
  sessionId: string;
  origin: string;
  isHttp: boolean;
  externalProjectId: string;
  projectName: string;
  description: string | null;
  existingProjectId: string | null;
  servers: ManagedImportPreviewServer[];
  skills: ManagedImportPreviewSkill[];
}

export interface ApplyServerChoice {
  externalId: string;
  include: boolean;
  restore: boolean;
  name: string;
  host: string;
  username: string;
  port: number;
  authType: 'password' | 'key' | 'publickey';
  keyPath: string;
  /** 留空传 null（密码只存内存 state，导入完成或取消后丢弃，不持久化） */
  password: string | null;
}

export interface ApplySkillChoice {
  externalId: string;
  selected: boolean;
}

export interface ApplyImportRequest {
  sessionId: string;
  projectName: string;
  servers: ApplyServerChoice[];
  skills: ApplySkillChoice[];
}

export interface ApplyImportResult {
  projectId: string;
  projectName: string;
  importedServers: number;
  updatedServers: number;
  skippedServers: string[];
  importedSkills: string[];
  skippedSkills: string[];
}
