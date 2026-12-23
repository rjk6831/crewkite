// The Windows side of two checks Node cannot make (Proposed ADR 0085).
//
//   run <control-fd|-> <executable> [arguments]
//     Starts the executable inside a job object and stays until that job is empty, so this
//     process stands for the whole job the way a process group ID does on macOS and Linux.
//     Nothing in the job can leave it. The job dies with this process.
//   inspect <path>
//     Says who owns a path and whether anyone else can change or read it.
//   private <directory>
//     Creates a directory only this user, the system and administrators can open.
//   group <pid> <caller>
//     Says whether a process stands for a group: this program holding one, or a child of the
//     caller. Windows gives the number of an ended process to the next one it starts.

#ifndef UNICODE
#define UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <aclapi.h>
#include <io.h>
#include <sddl.h>
#include <stdio.h>
#include <stdlib.h>
#include <tlhelp32.h>
#include <wchar.h>

enum { FAILED = 125, NOT_STARTED = 126, EXISTS = 17, NO_GROUP = 18 };
// How long processes the leader left behind may keep running once it is gone.
enum { LEFTOVER_MS = 1000, POLL_MS = 100 };

static HANDLE job;
static HANDLE control = INVALID_HANDLE_VALUE;
static DWORD leader;

static int failed(const wchar_t *step) {
  fwprintf(stderr, L"crewkite-host: %ls failed (%lu)\n", step, GetLastError());
  return FAILED;
}

// The child gets the console signal. This process has to outlive it to report the empty job.
static BOOL WINAPI keep_running(DWORD event) {
  (void)event;
  return TRUE;
}

// T asks the child's console group to stop. K, or the controller going away, ends the job.
static DWORD WINAPI read_control(void *unused) {
  char command;
  DWORD count;
  (void)unused;
  while (ReadFile(control, &command, 1, &count, NULL) && count == 1) {
    if (command == 'T') GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, leader);
    if (command == 'K') break;
  }
  TerminateJobObject(job, 1);
  return 0;
}

static BOOL job_empty(void) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION state;
  return QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &state, sizeof state,
                                   NULL) &&
         state.ActiveProcesses == 0;
}

// The first argument ends at its closing quote, or at white space when it has none. The rest of
// the line goes to the child byte for byte, so no argument is quoted twice.
static wchar_t *skip_argument(wchar_t *line) {
  if (*line == L'"') {
    line++;
    while (*line && *line != L'"') line++;
    if (*line) line++;
  } else {
    while (*line && *line != L' ' && *line != L'\t') line++;
  }
  while (*line == L' ' || *line == L'\t') line++;
  return line;
}

static int run(int count, wchar_t **values) {
  STARTUPINFOEXW startup;
  PROCESS_INFORMATION child;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  HANDLE inherited[3];
  DWORD inherited_count = 0;
  SIZE_T size = 0;
  DWORD code = FAILED;
  wchar_t *line = GetCommandLineW();
  int index;

  if (count < 4) return FAILED;
  if (wcscmp(values[2], L"-") != 0) {
    wchar_t *end;
    long descriptor = wcstol(values[2], &end, 10);
    if (*end || descriptor < 3 || descriptor > 64) return FAILED;
    control = (HANDLE)_get_osfhandle((int)descriptor);
    if (control == INVALID_HANDLE_VALUE) return failed(L"control handle");
    SetHandleInformation(control, HANDLE_FLAG_INHERIT, 0);
  }
  for (index = 0; index < 3; index++) line = skip_argument(line);

  job = CreateJobObjectW(NULL, NULL);
  if (!job) return failed(L"CreateJobObject");
  ZeroMemory(&limits, sizeof limits);
  // No breakaway flag is set, so a descendant that asks to leave the job is refused.
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits))
    return failed(L"SetInformationJobObject");

  ZeroMemory(&startup, sizeof startup);
  startup.StartupInfo.cb = sizeof startup;
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  {
    HANDLE standard[3];
    standard[0] = startup.StartupInfo.hStdInput;
    standard[1] = startup.StartupInfo.hStdOutput;
    standard[2] = startup.StartupInfo.hStdError;
    for (index = 0; index < 3; index++) {
      DWORD seen;
      if (!standard[index] || standard[index] == INVALID_HANDLE_VALUE) continue;
      if (!SetHandleInformation(standard[index], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
        return failed(L"SetHandleInformation");
      for (seen = 0; seen < inherited_count && inherited[seen] != standard[index]; seen++) {
      }
      if (seen == inherited_count) inherited[inherited_count++] = standard[index];
    }
  }
  // Only the three standard handles pass on. The control pipe stays here.
  InitializeProcThreadAttributeList(NULL, 1, 0, &size);
  startup.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(size);
  if (!startup.lpAttributeList ||
      !InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size))
    return failed(L"InitializeProcThreadAttributeList");
  if (inherited_count &&
      !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                 inherited, inherited_count * sizeof(HANDLE), NULL, NULL))
    return failed(L"UpdateProcThreadAttribute");

  SetConsoleCtrlHandler(keep_running, TRUE);
  // Suspended until it is in the job, so it cannot start anything outside it.
  if (!CreateProcessW(values[3], line, NULL, NULL, inherited_count > 0,
                      CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT,
                      NULL, NULL, &startup.StartupInfo, &child)) {
    failed(L"CreateProcess");
    return NOT_STARTED;
  }
  if (!AssignProcessToJobObject(job, child.hProcess)) {
    failed(L"AssignProcessToJobObject");
    TerminateProcess(child.hProcess, 1);
    return NOT_STARTED;
  }
  leader = child.dwProcessId;
  if (control != INVALID_HANDLE_VALUE && !CreateThread(NULL, 0, read_control, NULL, 0, NULL)) {
    failed(L"CreateThread");
    TerminateJobObject(job, 1);
    return NOT_STARTED;
  }
  ResumeThread(child.hThread);
  CloseHandle(child.hThread);
  // The reader at the other end sees the stream close when the job closes it.
  for (index = 0; index < 3; index++) _close(index);

  WaitForSingleObject(child.hProcess, INFINITE);
  GetExitCodeProcess(child.hProcess, &code);
  {
    ULONGLONG until = GetTickCount64() + LEFTOVER_MS;
    while (!job_empty() && GetTickCount64() < until) Sleep(POLL_MS / 10);
    while (!job_empty()) {
      TerminateJobObject(job, 1);
      Sleep(POLL_MS / 10);
    }
  }
  return (int)code;
}

static PSID current_user(void) {
  HANDLE token;
  DWORD size = 0;
  TOKEN_USER *user;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
  GetTokenInformation(token, TokenUser, NULL, 0, &size);
  user = (TOKEN_USER *)malloc(size);
  if (!user || !GetTokenInformation(token, TokenUser, user, size, &size)) return NULL;
  CloseHandle(token);
  return user->User.Sid;
}

// TrustedInstaller owns the files Windows itself installs.
static const wchar_t *installer =
    L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

static BOOL system_account(PSID sid) {
  wchar_t *text;
  BOOL same;
  if (IsWellKnownSid(sid, WinLocalSystemSid) || IsWellKnownSid(sid, WinBuiltinAdministratorsSid))
    return TRUE;
  if (!ConvertSidToStringSidW(sid, &text)) return FALSE;
  same = wcscmp(text, installer) == 0;
  LocalFree(text);
  return same;
}

static int inspect(const wchar_t *path) {
  const DWORD change = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
                       FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER;
  const DWORD look = FILE_READ_DATA | FILE_EXECUTE;
  GENERIC_MAPPING map = {FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE,
                         FILE_ALL_ACCESS};
  BY_HANDLE_FILE_INFORMATION state;
  PSECURITY_DESCRIPTOR descriptor;
  PSID owner, user = current_user();
  PACL list;
  BOOL shared_write = FALSE, shared_read = FALSE;
  DWORD index, result;
  // The link itself is opened, never what it points at.
  HANDLE file = CreateFileW(path, READ_CONTROL | FILE_READ_ATTRIBUTES,
                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                            OPEN_EXISTING,
                            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (!user) return failed(L"current user");
  if (file == INVALID_HANDLE_VALUE) return failed(L"open");
  if (!GetFileInformationByHandle(file, &state)) return failed(L"file information");
  result = GetSecurityInfo(file, SE_FILE_OBJECT,
                           OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, NULL,
                           &list, NULL, &descriptor);
  if (result != ERROR_SUCCESS || !owner) return failed(L"security information");
  // No list at all means everyone has full access.
  if (!list) shared_write = shared_read = TRUE;
  for (index = 0; list && index < list->AceCount; index++) {
    ACE_HEADER *entry;
    ACCESS_ALLOWED_ACE *allowed;
    DWORD mask;
    if (!GetAce(list, index, (void **)&entry)) return failed(L"access list");
    if (entry->AceFlags & INHERIT_ONLY_ACE) continue;
    if (entry->AceType == ACCESS_DENIED_ACE_TYPE) continue;
    if (entry->AceType != ACCESS_ALLOWED_ACE_TYPE) {
      // A kind of entry this reader does not know may grant anything, so it counts as shared.
      shared_write = shared_read = TRUE;
      continue;
    }
    allowed = (ACCESS_ALLOWED_ACE *)entry;
    if (EqualSid(&allowed->SidStart, user) || system_account(&allowed->SidStart) ||
        IsWellKnownSid(&allowed->SidStart, WinCreatorOwnerRightsSid))
      continue;
    mask = allowed->Mask;
    MapGenericMask(&mask, &map);
    if (mask & change) shared_write = TRUE;
    if (mask & look) shared_read = TRUE;
  }
  printf("{\"owner\":\"%s\",\"sharedWrite\":%s,\"sharedRead\":%s,\"kind\":\"%s\",\"links\":%lu}\n",
         EqualSid(owner, user) ? "user" : system_account(owner) ? "system" : "other",
         shared_write ? "true" : "false", shared_read ? "true" : "false",
         state.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT ? "link"
         : state.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY   ? "directory"
                                                               : "file",
         state.nNumberOfLinks);
  return 0;
}

static int make_private(const wchar_t *path) {
  SECURITY_ATTRIBUTES attributes;
  wchar_t text[512];
  wchar_t *sid;
  PSID user = current_user();
  if (!user || !ConvertSidToStringSidW(user, &sid)) return failed(L"current user");
  // Protected, so nothing is inherited from the parent. What is created inside inherits this.
  if (_snwprintf_s(text, 512, _TRUNCATE,
                   L"O:%lsD:P(A;OICI;FA;;;%ls)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", sid, sid) < 0)
    return FAILED;
  ZeroMemory(&attributes, sizeof attributes);
  attributes.nLength = sizeof attributes;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          text, SDDL_REVISION_1, &attributes.lpSecurityDescriptor, NULL))
    return failed(L"security descriptor");
  if (CreateDirectoryW(path, &attributes)) return 0;
  if (GetLastError() == ERROR_ALREADY_EXISTS) return EXISTS;
  return failed(L"CreateDirectory");
}

static int group(const wchar_t *pid_text, const wchar_t *caller_text) {
  wchar_t own[MAX_PATH];
  const wchar_t *name;
  DWORD pid = wcstoul(pid_text, NULL, 10);
  DWORD caller = wcstoul(caller_text, NULL, 10);
  PROCESSENTRY32W entry;
  HANDLE list = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (list == INVALID_HANDLE_VALUE) return failed(L"process list");
  if (!GetModuleFileNameW(NULL, own, MAX_PATH)) return failed(L"own name");
  name = wcsrchr(own, L'\\');
  name = name ? name + 1 : own;
  entry.dwSize = sizeof entry;
  if (!Process32FirstW(list, &entry)) return failed(L"process list");
  do {
    if (entry.th32ProcessID != pid) continue;
    return pid == caller || entry.th32ParentProcessID == caller ||
                   _wcsicmp(entry.szExeFile, name) == 0
               ? 0
               : NO_GROUP;
  } while (Process32NextW(list, &entry));
  return NO_GROUP;
}

int wmain(int count, wchar_t **values) {
  if (count >= 4 && wcscmp(values[1], L"run") == 0) return run(count, values);
  if (count == 3 && wcscmp(values[1], L"inspect") == 0) return inspect(values[2]);
  if (count == 3 && wcscmp(values[1], L"private") == 0) return make_private(values[2]);
  if (count == 4 && wcscmp(values[1], L"group") == 0) return group(values[2], values[3]);
  return FAILED;
}
