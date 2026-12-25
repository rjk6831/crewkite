// Build only, never packaged. Gives a program CrewKite's icon, name and version, which Windows
// shows in Explorer, the taskbar and its security prompts. It runs before any signing.
// brand <program> <icon.png, 256 pixels square> <major.minor.patch>
#ifndef UNICODE
#define UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <wchar.h>

#define ENGLISH MAKELANGID(LANG_ENGLISH, SUBLANG_ENGLISH_US)

static BYTE block[8192];
static DWORD used;

static void put(const void *bytes, DWORD size) {
  if (used + size + 4 > sizeof block) ExitProcess(3);
  memcpy(block + used, bytes, size);
  used += size;
}
static void align(void) {
  while (used % 4) block[used++] = 0;
}
// Every version entry is its length, its value's length, its type, a name and a value.
static DWORD open_entry(WORD value, WORD type, const wchar_t *name) {
  align();
  DWORD at = used;
  WORD head[3] = {0, value, type};
  put(head, sizeof head);
  put(name, (DWORD)(wcslen(name) + 1) * 2);
  align();
  return at;
}
static void close_entry(DWORD at) {
  WORD length = (WORD)(used - at);
  memcpy(block + at, &length, 2);
}
static void text(const wchar_t *name, const wchar_t *value) {
  WORD size = (WORD)(wcslen(value) + 1);
  DWORD at = open_entry(size, 1, name);
  put(value, size * 2);
  close_entry(at);
}

static void version(const wchar_t *number, WORD major, WORD minor, WORD patch) {
  VS_FIXEDFILEINFO fixed = {0};
  fixed.dwSignature = 0xFEEF04BD;
  fixed.dwStrucVersion = 0x00010000;
  fixed.dwFileVersionMS = fixed.dwProductVersionMS = MAKELONG(minor, major);
  fixed.dwFileVersionLS = fixed.dwProductVersionLS = MAKELONG(0, patch);
  fixed.dwFileFlagsMask = VS_FFI_FILEFLAGSMASK;
  fixed.dwFileOS = VOS_NT_WINDOWS32;
  fixed.dwFileType = VFT_APP;
  DWORD root = open_entry(sizeof fixed, 0, L"VS_VERSION_INFO");
  put(&fixed, sizeof fixed);
  DWORD strings = open_entry(0, 1, L"StringFileInfo");
  DWORD table = open_entry(0, 1, L"040904b0");
  text(L"CompanyName", L"Raymond J. Kraft");
  text(L"FileDescription", L"CrewKite");
  text(L"FileVersion", number);
  text(L"InternalName", L"CrewKite");
  text(L"LegalCopyright", L"Raymond J. Kraft");
  text(L"OriginalFilename", L"CrewKite.exe");
  text(L"ProductName", L"CrewKite");
  text(L"ProductVersion", number);
  close_entry(table);
  close_entry(strings);
  DWORD variables = open_entry(0, 1, L"VarFileInfo");
  DWORD translation = open_entry(4, 0, L"Translation");
  WORD language[2] = {ENGLISH, 1200};
  put(language, sizeof language);
  close_entry(translation);
  close_entry(variables);
  close_entry(root);
}

int wmain(int argc, wchar_t **argv) {
  WORD major, minor, patch;
  if (argc != 4 || swscanf_s(argv[3], L"%hu.%hu.%hu", &major, &minor, &patch) != 3) return 2;
  static BYTE image[4 * 1024 * 1024];
  DWORD size = 0;
  HANDLE file = CreateFileW(argv[2], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  if (file == INVALID_HANDLE_VALUE || !ReadFile(file, image, sizeof image, &size, NULL) || size < 24 ||
      size == sizeof image)
    return 2;
  CloseHandle(file);

  // One icon of 256 pixels. Windows scales it down, and a width of 0 stands for 256.
#pragma pack(push, 1)
  struct {
    WORD reserved, type, count;
    BYTE width, height, colors, zero;
    WORD planes, bits;
    DWORD bytes;
    WORD id;
  } group = {0, 1, 1, 0, 0, 0, 0, 1, 32, size, 1};
#pragma pack(pop)
  version(argv[3], major, minor, patch);

  HANDLE update = BeginUpdateResourceW(argv[1], FALSE);
  if (!update || !UpdateResourceW(update, RT_ICON, MAKEINTRESOURCEW(1), ENGLISH, image, size) ||
      !UpdateResourceW(update, RT_GROUP_ICON, MAKEINTRESOURCEW(1), ENGLISH, &group, sizeof group) ||
      !UpdateResourceW(update, RT_VERSION, MAKEINTRESOURCEW(1), ENGLISH, block, used) ||
      !EndUpdateResourceW(update, FALSE)) {
    fprintf(stderr, "brand: %lu\n", GetLastError());
    return 1;
  }
  return 0;
}
