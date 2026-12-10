#include "pch.h"
#include "Feed.h"

#define FEED_FIRST_PORT 7340
#define FEED_PORTS 5
#define FEED_FRESH_MS 1500
#define MAGIC(a, b, c, d) ((UINT)(a) | ((UINT)(b) << 8) | ((UINT)(c) << 16) | ((UINT)(d) << 24))

static const char HELLO[8] = { 'P', 'D', 'C', 'A', 'M', '0', '0', '1' };

Feed::Feed() :
	_run(false),
	_socket(INVALID_SOCKET),
	_wake(CreateEventW(nullptr, TRUE, FALSE, nullptr)),
	_width(0),
	_height(0),
	_stamp(0),
	_connected(false)
{
	InitializeSRWLock(&_lock);
}

Feed::~Feed()
{
	Stop();
	if (_wake)
	{
		CloseHandle(_wake);
	}
}

void Feed::Start()
{
	if (_run.exchange(true))
		return;

	ResetEvent(_wake);
	_thread = std::thread([this] { Run(); });
}

void Feed::Stop()
{
	if (!_run.exchange(false))
		return;

	SetEvent(_wake);
	SOCKET s = _socket.exchange(INVALID_SOCKET);
	if (s != INVALID_SOCKET)
	{
		shutdown(s, SD_BOTH);
		closesocket(s);
	}

	if (_thread.joinable())
	{
		_thread.join();
	}

	AcquireSRWLockExclusive(&_lock);
	_stamp = 0;
	_connected = false;
	ReleaseSRWLockExclusive(&_lock);
}

void Feed::Run()
{
	WSADATA wsa{};
	WSAStartup(MAKEWORD(2, 2), &wsa);
	WinTraceFormat(0, 0, L"PhoneDeckCam feed thread started");

	while (_run)
	{
		bool talked = false;
		for (int i = 0; i < FEED_PORTS && _run; i++)
		{
			SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
			if (s == INVALID_SOCKET)
				break;

			sockaddr_in addr{};
			addr.sin_family = AF_INET;
			addr.sin_port = htons((u_short)(FEED_FIRST_PORT + i));
			addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

			BOOL nodelay = TRUE;
			setsockopt(s, IPPROTO_TCP, TCP_NODELAY, (const char*)&nodelay, sizeof(nodelay));
			int rcvbuf = 8 * 1024 * 1024;
			setsockopt(s, SOL_SOCKET, SO_RCVBUF, (const char*)&rcvbuf, sizeof(rcvbuf));
			DWORD timeout = 5000; // PhoneDeck sends a heartbeat every second
			setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char*)&timeout, sizeof(timeout));

			if (connect(s, (sockaddr*)&addr, sizeof(addr)) != 0)
			{
				closesocket(s);
				continue;
			}

			_socket = s;
			if (Session(s))
			{
				talked = true;
			}

			SOCKET old = _socket.exchange(INVALID_SOCKET);
			if (old != INVALID_SOCKET)
			{
				closesocket(old);
			}

			AcquireSRWLockExclusive(&_lock);
			_connected = false;
			_stamp = 0;
			ReleaseSRWLockExclusive(&_lock);

			if (talked)
				break; // it was PhoneDeck: start over from the first port
		}

		// PhoneDeck not running (or just went away): try again shortly.
		WaitForSingleObject(_wake, talked ? 300 : 1000);
	}

	WinTraceFormat(0, 0, L"PhoneDeckCam feed thread stopped");
	WSACleanup();
}

bool Feed::RecvAll(SOCKET s, BYTE* data, int size)
{
	int got = 0;
	while (got < size && _run)
	{
		int n = recv(s, (char*)data + got, size - got, 0);
		if (n <= 0)
			return false;

		got += n;
	}
	return got == size;
}

bool Feed::Session(SOCKET s)
{
	if (send(s, HELLO, sizeof(HELLO), 0) != sizeof(HELLO))
		return false;

	char reply[8]{};
	if (!RecvAll(s, (BYTE*)reply, sizeof(reply)) || memcmp(reply, HELLO, sizeof(HELLO)) != 0)
		return false; // something else owns this port

	WinTraceFormat(0, 0, L"PhoneDeckCam connected to PhoneDeck");
	AcquireSRWLockExclusive(&_lock);
	_connected = true;
	ReleaseSRWLockExclusive(&_lock);

	while (_run)
	{
		UINT header[4]{};
		if (!RecvAll(s, (BYTE*)header, sizeof(header)))
			return true;

		UINT magic = header[0], width = header[1], height = header[2], length = header[3];
		if (length > 64 * 1024 * 1024)
			return true; // garbage: drop the connection

		if (magic == MAGIC('P', 'D', 'F', 'R'))
		{
			if (!width || !height || (width & 1) || (height & 1) || length != width * height * 3 / 2)
				return true;

			_back.resize(length);
			if (!RecvAll(s, _back.data(), (int)length))
				return true;

			AcquireSRWLockExclusive(&_lock);
			_frame.swap(_back);
			_width = width;
			_height = height;
			_stamp = GetTickCount64();
			ReleaseSRWLockExclusive(&_lock);
		}
		else
		{
			std::string text(length, '\0');
			if (length && !RecvAll(s, (BYTE*)text.data(), (int)length))
				return true;

			if (magic == MAGIC('P', 'D', 'S', 'T'))
			{
				std::wstring wide;
				int n = MultiByteToWideChar(CP_UTF8, 0, text.data(), (int)text.size(), nullptr, 0);
				if (n > 0)
				{
					wide.resize(n);
					MultiByteToWideChar(CP_UTF8, 0, text.data(), (int)text.size(), wide.data(), n);
				}
				AcquireSRWLockExclusive(&_lock);
				_status = wide;
				ReleaseSRWLockExclusive(&_lock);
			}
		}
	}
	return true;
}

std::wstring Feed::Status()
{
	AcquireSRWLockShared(&_lock);
	std::wstring text = _connected
		? (_status.empty() ? L"Waiting for your phone…" : _status)
		: L"Open PhoneDeck on this PC to use your phone as a camera";
	ReleaseSRWLockShared(&_lock);
	return text;
}

static inline BYTE Clamp(int v)
{
	return (BYTE)(v < 0 ? 0 : v > 255 ? 255 : v);
}

bool Feed::Write(REFGUID format, UINT width, UINT height, BYTE* scanline0, LONG pitch, DWORD length)
{
	AcquireSRWLockShared(&_lock);
	bool ok = _stamp && GetTickCount64() - _stamp < FEED_FRESH_MS && _width == width && _height == height && _frame.size() >= (size_t)width * height * 3 / 2;
	if (ok)
	{
		const BYTE* srcY = _frame.data();
		const BYTE* srcUV = srcY + (size_t)width * height;

		if (format == MFVideoFormat_NV12)
		{
			// Y plane, then the interleaved UV plane right after it (same pitch)
			for (UINT y = 0; y < height; y++)
			{
				CopyMemory(scanline0 + (LONG_PTR)y * pitch, srcY + (size_t)y * width, width);
			}

			BYTE* dstUV = scanline0 + (LONG_PTR)height * pitch;
			for (UINT y = 0; y < height / 2; y++)
			{
				CopyMemory(dstUV + (LONG_PTR)y * pitch, srcUV + (size_t)y * width, width);
			}
		}
		else
		{
			// RGB32 (BGRX), BT.601 limited range
			for (UINT y = 0; y < height; y++)
			{
				BYTE* dst = scanline0 + (LONG_PTR)y * pitch;
				const BYTE* rowY = srcY + (size_t)y * width;
				const BYTE* rowUV = srcUV + (size_t)(y / 2) * width;
				for (UINT x = 0; x < width; x++)
				{
					int c = 298 * (rowY[x] - 16);
					int d = rowUV[x & ~1u] - 128;
					int e = rowUV[(x & ~1u) + 1] - 128;
					dst[0] = Clamp((c + 516 * d + 128) >> 8);
					dst[1] = Clamp((c - 100 * d - 208 * e + 128) >> 8);
					dst[2] = Clamp((c + 409 * e + 128) >> 8);
					dst[3] = 255;
					dst += 4;
				}
			}
		}
	}
	ReleaseSRWLockShared(&_lock);
	return ok;
}
