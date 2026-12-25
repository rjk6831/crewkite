// Test only, never packaged. macOS and Linux start a script by its first line and Windows does not.
// Tests copy this program to `<script>.exe`. It starts the script beside it with the interpreter
// that line names, on the same streams, and leaves with its exit code.
#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define LONG_PATH 32768

static int fail(const char *what) {
  fprintf(stderr, "script shim: %s (%lu)\n", what, GetLastError());
  return 125;
}

// The arguments as they were given, after the program's own name.
static const wchar_t *rest(const wchar_t *line) {
  BOOL quoted = FALSE;
  for (; *line && (quoted || (*line != L' ' && *line != L'\t')); line++)
    if (*line == L'"') quoted = !quoted;
  while (*line == L' ' || *line == L'\t') line++;
  return line;
}

int wmain(void) {
  static wchar_t script[LONG_PATH], wide[1024], interpreter[LONG_PATH], command[LONG_PATH];
  DWORD size = GetModuleFileNameW(NULL, script, LONG_PATH);
  if (size < 5 || size >= LONG_PATH) return fail("no name");
  script[size - 4] = 0;

  HANDLE file = CreateFileW(script, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, 0, NULL);
  if (file == INVALID_HANDLE_VALUE) return fail("no script beside it");
  char first[1024];
  DWORD read = 0;
  BOOL ok = ReadFile(file, first, sizeof first - 1, &read, NULL);
  CloseHandle(file);
  if (!ok || read < 3 || first[0] != '#' || first[1] != '!') return fail("no first line");
  first[read] = 0;
  first[strcspn(first, "\r\n")] = 0;
  if (!MultiByteToWideChar(CP_UTF8, 0, first + 2, -1, wide, 1024)) return fail("first line");

  if (wcsstr(wide, L"node")) {
    if (GetFileAttributesW(wide) != INVALID_FILE_ATTRIBUTES) wcscpy_s(interpreter, LONG_PATH, wide);
    else if (!SearchPathW(NULL, L"node.exe", NULL, LONG_PATH, interpreter, NULL)) return fail("no node");
  } else {
    wchar_t programs[MAX_PATH];
    if (!GetEnvironmentVariableW(L"ProgramFiles", programs, MAX_PATH))
      wcscpy_s(programs, MAX_PATH, L"C:\\Program Files");
    swprintf_s(interpreter, LONG_PATH, L"%s\\Git\\usr\\bin\\%s.exe", programs,
               wcsstr(wide, L"bash") ? L"bash" : L"sh");
  }
  if (swprintf_s(command, LONG_PATH, L"\"%s\" \"%s\" %s", interpreter, script, rest(GetCommandLineW())) < 0)
    return fail("arguments");

  // The script goes when this program is ended, as it does when it is one process.
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit = {0};
  limit.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof limit))
    return fail("job");

  STARTUPINFOW start;
  GetStartupInfoW(&start);
  start.lpTitle = NULL;
  start.dwFlags |= STARTF_USESTDHANDLES;
  start.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  start.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  PROCESS_INFORMATION child;
  if (!CreateProcessW(interpreter, command, NULL, NULL, TRUE, CREATE_SUSPENDED, NULL, NULL, &start, &child))
    return fail("start");
  AssignProcessToJobObject(job, child.hProcess);
  ResumeThread(child.hThread);
  WaitForSingleObject(child.hProcess, INFINITE);
  DWORD code = 125;
  GetExitCodeProcess(child.hProcess, &code);
  return (int)code;
}
