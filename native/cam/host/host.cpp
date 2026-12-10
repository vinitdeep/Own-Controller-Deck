// PhoneDeckCamHost: creates the "PhoneDeck Camera" device (Windows 11 virtual camera)
// for as long as PhoneDeck keeps this process running. PhoneDeck talks to it over
// stdin/stdout:
//   stdout: "ready" once the camera exists, or "error <step> 0x<hresult>"
//   stdin:  "stop" or end-of-file (PhoneDeck quit or crashed) -> camera removed, exit
// The media source itself (PhoneDeckCam.dll) must be registered under HKLM once
// (needs admin); this program does not need admin.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfvirtualcamera.h>
#include <stdio.h>
#include <string.h>

#pragma comment(lib, "mfplat")
#pragma comment(lib, "mfsensorgroup")
#pragma comment(lib, "ole32")

static const wchar_t* CLSID_STR = L"{9d16a1cf-fbdd-4f55-9c29-a25b39ae8c86}";

static void say(const char* text)
{
	fputs(text, stdout);
	fputc('\n', stdout);
	fflush(stdout);
}

static int fail(const char* step, HRESULT hr)
{
	char line[128];
	sprintf_s(line, "error %s 0x%08X", step, (unsigned)hr);
	say(line);
	return 1;
}

int wmain(int argc, wchar_t** argv)
{
	const wchar_t* name = L"PhoneDeck Camera";
	for (int i = 1; i + 1 < argc; i++)
	{
		if (!wcscmp(argv[i], L"--name"))
			name = argv[++i];
	}

	HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
	if (FAILED(hr))
		return fail("com", hr);

	hr = MFStartup(MF_VERSION);
	if (FAILED(hr))
		return fail("mfstartup", hr);

	IMFVirtualCamera* vcam = nullptr;
	hr = MFCreateVirtualCamera(MFVirtualCameraType_SoftwareCameraSource, MFVirtualCameraLifetime_Session, MFVirtualCameraAccess_CurrentUser,
		name, CLSID_STR, nullptr, 0, &vcam);
	if (FAILED(hr))
		return fail("create", hr);

	hr = vcam->Start(nullptr);
	if (FAILED(hr))
	{
		vcam->Remove();
		vcam->Release();
		return fail("start", hr);
	}

	say("ready");

	// Wait until PhoneDeck says stop or goes away (its end of the pipe closes).
	HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
	char buf[256];
	DWORD got = 0;
	while (ReadFile(in, buf, sizeof(buf) - 1, &got, nullptr) && got)
	{
		buf[got] = 0;
		if (strstr(buf, "stop"))
			break;
	}

	// Remove only (not Shutdown): Shutdown would shut the media source down twice.
	vcam->Remove();
	vcam->Release();
	MFShutdown();
	CoUninitialize();
	say("removed");
	return 0;
}
