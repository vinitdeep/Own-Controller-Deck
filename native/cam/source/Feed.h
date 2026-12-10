#pragma once

// PhoneDeck Camera feed.
// The media source runs inside Windows' Frame Server service (session 0), so it
// cannot share memory with the PhoneDeck app by name. It connects to PhoneDeck
// over a localhost socket instead (ports 7340..7344) and keeps the newest frame.
//
// Protocol (little endian):
//   client -> "PDCAM001"           (8 bytes)
//   server -> "PDCAM001"           (8 bytes)
//   server -> header { magic, width, height, length } + payload, repeated:
//             'PDFR' = NV12 frame (length == width * height * 3 / 2), top-down
//             'PDST' = status text for the waiting screen (UTF-8)
//             'PDHB' = heartbeat (length 0)
// Connecting is also how PhoneDeck learns that an app has opened the camera.

class Feed
{
public:
	Feed();
	~Feed();

	void Start();
	void Stop();

	// Writes the newest frame (if it is fresh) as NV12 or RGB32 into a locked MF buffer.
	// Returns false when there is nothing recent; the caller then draws the waiting screen.
	bool Write(REFGUID format, UINT width, UINT height, BYTE* scanline0, LONG pitch, DWORD length);

	// Text for the waiting screen.
	std::wstring Status();

private:
	void Run();
	bool Session(SOCKET s);
	bool RecvAll(SOCKET s, BYTE* data, int size);

	std::thread _thread;
	std::atomic<bool> _run;
	std::atomic<SOCKET> _socket;
	HANDLE _wake;

	SRWLOCK _lock;
	std::vector<BYTE> _frame;   // newest NV12 frame
	std::vector<BYTE> _back;    // being received
	UINT _width;
	UINT _height;
	ULONGLONG _stamp;           // GetTickCount64 of the newest frame
	std::wstring _status;
	bool _connected;
};
