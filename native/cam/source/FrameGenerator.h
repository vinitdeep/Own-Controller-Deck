#pragma once

#include "Feed.h"

// PhoneDeck: fills each camera sample with the newest phone frame from the Feed,
// or with a "waiting for your phone" screen drawn with Direct2D (CPU / WIC).
// Based on VCamSample's FrameGenerator (MIT, Simon Mourier); the GPU path was
// dropped: CPU samples work in every app and the frames arrive on the CPU anyway.
class FrameGenerator
{
	UINT _width;
	UINT _height;
	ULONGLONG _frame;
	std::wstring _drawn;      // text currently on the waiting screen
	Feed _feed;
	wil::com_ptr_nothrow<ID2D1RenderTarget> _renderTarget;
	wil::com_ptr_nothrow<ID2D1SolidColorBrush> _textBrush;
	wil::com_ptr_nothrow<ID2D1SolidColorBrush> _dimBrush;
	wil::com_ptr_nothrow<ID2D1SolidColorBrush> _accentBrush;
	wil::com_ptr_nothrow<IDWriteTextFormat> _titleFormat;
	wil::com_ptr_nothrow<IDWriteTextFormat> _textFormat;
	wil::com_ptr_nothrow<IDWriteFactory> _dwrite;
	wil::com_ptr_nothrow<IWICBitmap> _bitmap;

	HRESULT DrawWaiting(const std::wstring& text);

public:
	FrameGenerator() :
		_width(0),
		_height(0),
		_frame(0)
	{
	}

	HRESULT EnsureRenderTarget(UINT width, UINT height);
	HRESULT Generate(IMFSample* sample, REFGUID format, IMFSample** outSample);
	void StartFeed() { _feed.Start(); }
	void StopFeed() { _feed.Stop(); }
};
