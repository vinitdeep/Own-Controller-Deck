#include "pch.h"
#include "Undocumented.h"
#include "Tools.h"
#include "EnumNames.h"
#include "MFTools.h"
#include "FrameGenerator.h"

HRESULT FrameGenerator::EnsureRenderTarget(UINT width, UINT height)
{
	if (!_renderTarget || _width != width || _height != height)
	{
		_renderTarget.reset();
		_bitmap.reset();

		// a D2D1 render target on a WIC bitmap (CPU)
		wil::com_ptr_nothrow<ID2D1Factory> d2d1Factory;
		RETURN_IF_FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, IID_PPV_ARGS(&d2d1Factory)));

		wil::com_ptr_nothrow<IWICImagingFactory> wicFactory;
		RETURN_IF_FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&wicFactory)));
		RETURN_IF_FAILED(wicFactory->CreateBitmap(width, height, GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnDemand, &_bitmap));

		D2D1_RENDER_TARGET_PROPERTIES props{};
		props.pixelFormat.format = DXGI_FORMAT_B8G8R8A8_UNORM;
		props.pixelFormat.alphaMode = D2D1_ALPHA_MODE_PREMULTIPLIED;
		RETURN_IF_FAILED(d2d1Factory->CreateWicBitmapRenderTarget(_bitmap.get(), props, &_renderTarget));

		RETURN_IF_FAILED(_renderTarget->CreateSolidColorBrush(D2D1::ColorF(0.93f, 0.95f, 1.0f, 1), &_textBrush));
		RETURN_IF_FAILED(_renderTarget->CreateSolidColorBrush(D2D1::ColorF(0.62f, 0.67f, 0.80f, 1), &_dimBrush));
		RETURN_IF_FAILED(_renderTarget->CreateSolidColorBrush(D2D1::ColorF(0.36f, 0.55f, 1.0f, 1), &_accentBrush));

		RETURN_IF_FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), (IUnknown**)&_dwrite));
		float scale = height / 720.0f;
		RETURN_IF_FAILED(_dwrite->CreateTextFormat(L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, 54 * scale, L"", &_titleFormat));
		RETURN_IF_FAILED(_titleFormat->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER));
		RETURN_IF_FAILED(_dwrite->CreateTextFormat(L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, 30 * scale, L"", &_textFormat));
		RETURN_IF_FAILED(_textFormat->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER));

		_width = width;
		_height = height;
		_drawn.clear();
	}

	_frame = 0;
	return S_OK;
}

// The waiting screen: dark background, a camera glyph, the name and a status line.
// Redrawn only when the text changes.
HRESULT FrameGenerator::DrawWaiting(const std::wstring& text)
{
	if (text == _drawn)
		return S_OK;

	float w = (float)_width, h = (float)_height, s = h / 720.0f;
	_renderTarget->BeginDraw();
	_renderTarget->Clear(D2D1::ColorF(0.043f, 0.063f, 0.125f, 1)); // #0b1020, PhoneDeck's background

	// camera glyph
	float cx = w / 2, cy = h / 2 - 90 * s;
	auto body = D2D1::RoundedRect(D2D1::RectF(cx - 70 * s, cy - 45 * s, cx + 50 * s, cy + 45 * s), 14 * s, 14 * s);
	_renderTarget->DrawRoundedRectangle(body, _accentBrush.get(), 6 * s);
	_renderTarget->DrawLine(D2D1::Point2F(cx + 50 * s, cy - 10 * s), D2D1::Point2F(cx + 85 * s, cy - 32 * s), _accentBrush.get(), 6 * s);
	_renderTarget->DrawLine(D2D1::Point2F(cx + 85 * s, cy - 32 * s), D2D1::Point2F(cx + 85 * s, cy + 32 * s), _accentBrush.get(), 6 * s);
	_renderTarget->DrawLine(D2D1::Point2F(cx + 85 * s, cy + 32 * s), D2D1::Point2F(cx + 50 * s, cy + 10 * s), _accentBrush.get(), 6 * s);

	const wchar_t* title = L"PhoneDeck Camera";
	_renderTarget->DrawText(title, (UINT32)wcslen(title), _titleFormat.get(), D2D1::RectF(0, h / 2, w, h / 2 + 80 * s), _textBrush.get());
	_renderTarget->DrawText(text.c_str(), (UINT32)text.size(), _textFormat.get(), D2D1::RectF(60 * s, h / 2 + 90 * s, w - 60 * s, h), _dimBrush.get());
	RETURN_IF_FAILED(_renderTarget->EndDraw());

	_drawn = text;
	return S_OK;
}

HRESULT FrameGenerator::Generate(IMFSample* sample, REFGUID format, IMFSample** outSample)
{
	RETURN_HR_IF_NULL(E_POINTER, sample);
	RETURN_HR_IF_NULL(E_POINTER, outSample);
	*outSample = nullptr;

	wil::com_ptr_nothrow<IMFMediaBuffer> mediaBuffer;
	RETURN_IF_FAILED(sample->GetBufferByIndex(0, &mediaBuffer));
	wil::com_ptr_nothrow<IMF2DBuffer2> buffer2D;
	BYTE* scanline;
	LONG pitch;
	BYTE* start;
	DWORD length;
	RETURN_IF_FAILED(mediaBuffer->QueryInterface(IID_PPV_ARGS(&buffer2D)));
	RETURN_IF_FAILED(buffer2D->Lock2DSize(MF2DBuffer_LockFlags_Write, &scanline, &pitch, &start, &length));

	HRESULT hr = S_OK;
	if (!_feed.Write(format, _width, _height, scanline, pitch, length))
	{
		// no phone picture right now: show the waiting screen
		hr = _renderTarget ? DrawWaiting(_feed.Status()) : E_UNEXPECTED;
		wil::com_ptr_nothrow<IWICBitmapLock> lock;
		if (SUCCEEDED(hr))
		{
			hr = _bitmap->Lock(nullptr, WICBitmapLockRead, &lock);
		}

		if (SUCCEEDED(hr))
		{
			UINT wicStride = 0, wicSize = 0;
			WICInProcPointer wicPointer = nullptr;
			hr = lock->GetStride(&wicStride);
			if (SUCCEEDED(hr))
			{
				hr = lock->GetDataPointer(&wicSize, &wicPointer);
			}

			if (SUCCEEDED(hr))
			{
				if (format == MFVideoFormat_NV12)
				{
					hr = RGB32ToNV12(wicPointer, wicSize, wicStride, _width, _height, scanline, length, pitch);
				}
				else
				{
					for (UINT y = 0; y < _height; y++)
					{
						CopyMemory(scanline + (LONG_PTR)y * pitch, wicPointer + (size_t)y * wicStride, _width * 4);
					}
				}
			}
		}
	}

	buffer2D->Unlock2D();
	RETURN_IF_FAILED(hr);

	_frame++;
	sample->AddRef();
	*outSample = sample;
	return S_OK;
}
