#pragma once
#include <stdint.h>

#ifdef ASS_GLASS_HOST_EXPORTS
#define RG_API __declspec(dllexport)
#else
#define RG_API __declspec(dllimport)
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct RG_OptionsData {
    double radius, bezel_width, distortion, inset, width, height, rows;
    double heat_height, summary_height, quota_height, row_height;
    double content_inset, section_gap, heat_bottom, reduced_motion;
} RG_OptionsData;

typedef struct RG_StatsData {
    uint64_t submitted, presented, captured, readback_bytes;
    uint64_t creates, moves, light_history_resets;
    double capture_ms, gpu_ms, render_to_present_ms, source_age_ms, luminance;
    uint32_t backend, error, last_capture_error, dragging;
    int32_t x, y, width, height, pacer_ms;
} RG_StatsData;

enum RG_StartResult {
    RG_STARTED = 0,
    RG_WRONG_WINDOW_THREAD = 1,
    RG_CAPTURE_EXCLUSION_FAILED = 2,
    RG_WAKE_CLASS_FAILED = 3,
    RG_WAKE_WINDOW_FAILED = 4,
};

/* Call on the widget window's UI thread. Stop before destroying the window
   or suspending its capture session, and start again after unlocking. */
RG_API int32_t __cdecl RG_Start(void* hwnd);
RG_API void __cdecl RG_Stop(void);
/* A non-finite field retains the existing value, apart from summary_height
   and quota_height, which default to zero when omitted. */
RG_API void __cdecl RG_Options(const RG_OptionsData* options);
RG_API void __cdecl RG_Drag(void);
RG_API void __cdecl RG_EndDrag(void);
RG_API void __cdecl RG_Stats(RG_StatsData* stats);

#ifdef __cplusplus
}
#endif
