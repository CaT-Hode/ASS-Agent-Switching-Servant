#ifdef ASS_GLASS_NODE
#include <node_api.h>
#endif
#include "request-glass.h"
#include "desktop-glass/DesktopGlass.h"
#include <dwmapi.h>
#include <roapi.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <limits>
#include <string>
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace {
struct DpiScope {
    DPI_AWARENESS_CONTEXT previous=SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    ~DpiScope(){if(previous)SetThreadDpiAwarenessContext(previous);}
};

HWND owner=nullptr;DG_Handle glass=nullptr;HMONITOR monitor=nullptr;
HWND wakeWindow=nullptr;
UINT_PTR retryTimer=0;
constexpr UINT msgSyncGeometry=WM_APP+17;
constexpr UINT msgRebind=WM_APP+18;
constexpr int cursorSettleMs=16,wgcSettleMs=45,dxgiIdleIntervalMs=16,wgcIdleIntervalMs=60;
constexpr float hoverReachDip=104.f,hoverStretchDip=4.f;
// Accommodate the full settings range, including all rows and both quota bars,
// with room for spring overshoot. A slider step must not recreate capture.
constexpr float maxWidgetWidthDip=588.f,maxWidgetHeightDip=436.f;

// Shared state between the host UI thread and the dedicated glass worker.
std::mutex stateMutex;
float radius=48,inset=6,targetWidth=0,targetHeight=0,heatHeight=43;
float bezelWidth=18,distortion=40;
float visualWidth=0,visualHeight=0,widthVelocity=0,heightVelocity=0;
float jellyPressure=0,jellyPressureVel=0,pressTarget=0,jellyStretchY=0,jellyStretchYVel=0;
float rowHeight=27,contentInset=10,sectionGap=4,heatBottom=10,summaryHeight=0,quotaHeight=0;
int requestRows=0;
int capacityW=0,capacityH=0,anchorBottom=0;
int lastX=0,lastY=0,lastW=0,lastH=0,lastPad=0;
bool dragging=false,moving=false,reduced=false,motionOverridden=false;
POINT grip{},targetOrigin{};
ULONGLONG lastStepTick=0;
uint64_t creates=0,moves=0;
HRESULT failure=S_OK;
DG_Stats cachedStats{};

// Keep one presented geometry in flight until the UI thread has positioned both HWNDs.
struct SyncRect {int x=0,y=0,w=0,h=0,pad=0;};
std::mutex syncMutex;
SyncRect pendingSync{};
std::atomic_bool syncPosted{false},revealed{false},rebindPosted{false};
std::atomic<HMONITOR> requestedMonitor{nullptr};
std::atomic<HRESULT> workerError{S_OK};
std::atomic<int> reportedPacerMs{wgcIdleIntervalMs};
std::atomic<ULONGLONG> lastPresentedTick{0};

// Single dedicated native glass worker thread: runs completely off the host UI thread
// when stationary (0 PostMessage to UI thread, 0 interference with 1s content updates).
std::thread glassThread;
HANDLE wakeEvent=nullptr,waitTimer=nullptr;
std::atomic_bool workerStopping{false};

#ifdef ASS_GLASS_REVIEW
bool frozen=false,samplingPaused=false;
double geometryMs=0;
std::atomic<int> renderDelayMs{0};
std::mutex reviewMutex;
std::condition_variable reviewDone;
uint64_t reviewReqSeq=0,reviewAckSeq=0;
#endif

void SpringParam(float& value,float& speed,float target,float dt,float stiffness,float damping,float omega){
    if(reduced||(std::abs(value-target)<.05f&&std::abs(speed)<.2f)){value=target;speed=0;return;}
    float offset=value-target,e=std::exp(-damping*dt),c=std::cos(omega*dt),s=std::sin(omega*dt);
    value=target+e*(offset*c+(speed+damping*offset)*s/omega);
    speed=e*(speed*c-(damping*speed+stiffness*offset)*s/omega);
}
void ElasticSpring(float& value,float& speed,float target,float dt,float stiffness,float damping,float omega){
    if(reduced||(std::abs(value-target)<.002f&&std::abs(speed)<.01f)){value=target;speed=0;return;}
    float offset=value-target,e=std::exp(-damping*dt),c=std::cos(omega*dt),s=std::sin(omega*dt);
    value=target+e*(offset*c+(speed+damping*offset)*s/omega);
    speed=e*(speed*c-(damping*speed+stiffness*offset)*s/omega);
}

struct HoverSpring {
    float value=0,speed=0;
    bool Step(float target,float dt){
        ElasticSpring(value,speed,target,dt,324.f,12.6f,12.85457f);
        return speed!=0||value!=target;
    }
};

void SignalWorker(){if(wakeEvent)SetEvent(wakeEvent);}

void StopWorker(){
    if(glass)DG_SetFrameWakeEvent(glass,nullptr);
    workerStopping.store(true,std::memory_order_release);
    SignalWorker();
    if(glassThread.joinable())glassThread.join();
    if(waitTimer){CloseHandle(waitTimer);waitTimer=nullptr;}
    if(wakeEvent){CloseHandle(wakeEvent);wakeEvent=nullptr;}
    syncPosted.store(false,std::memory_order_release);
    rebindPosted.store(false,std::memory_order_release);
}

void PostRebind(HMONITOR nextMon,HRESULT err){
    if(FAILED(err))workerError.store(err,std::memory_order_release);
    if(nextMon)requestedMonitor.store(nextMon,std::memory_order_release);
    if(wakeWindow&&!rebindPosted.exchange(true,std::memory_order_acq_rel)){
        if(!PostMessageW(wakeWindow,msgRebind,0,0))rebindPosted.store(false,std::memory_order_release);
    }
}

void WorkerLoop(DG_Handle handle,HWND host,HWND wake,HMONITOR initialMonitor){
    DpiScope dpiContext;
    HRESULT comInit=RoInitialize(RO_INIT_MULTITHREADED);
    if(FAILED(comInit)){PostRebind(nullptr,comInit);return;}
    HANDLE handles[2]={wakeEvent,waitTimer};
    bool firstRun=true;
    int syncedX=INT_MIN,syncedY=INT_MIN,syncedW=0,syncedH=0,syncedPad=0;
    POINT prevCursor{INT_MIN,INT_MIN};
    ULONGLONG lastCursorMoveTick=0;
    HoverSpring hoverLight,hoverX,hoverY;
    POINT lightCursor{};
    bool useVSync=false;
    int sleepMs=cursorSettleMs;

    while(!workerStopping.load(std::memory_order_acquire)){
        if(!firstRun){
            if(useVSync){
                // Lock active drag/jelly (and active DXGI background playback) to monitor VBlank.
                if(FAILED(DwmFlush())){
                    LARGE_INTEGER due{};due.QuadPart=-16LL*10000LL;
                    if(waitTimer)SetWaitableTimer(waitTimer,&due,0,nullptr,nullptr,FALSE);
                    WaitForMultipleObjects(waitTimer?2:1,handles,FALSE,16);
                }
            }else{
                // Push-driven WGC stationary wait: wakes in <0.1ms the instant DWM delivers a
                // new frame via pool.FrameArrived (wakeEvent), with waitTimer only as cursor/settle fallback.
                LARGE_INTEGER due{};due.QuadPart=-LONGLONG(sleepMs)*10000LL;
                if(waitTimer)SetWaitableTimer(waitTimer,&due,0,nullptr,nullptr,FALSE);
                WaitForMultipleObjects(waitTimer?2:1,handles,FALSE,DWORD(sleepMs));
            }
        }
        firstRun=false;
        if(workerStopping.load(std::memory_order_acquire))break;
        if(!IsWindow(host)||!IsWindowVisible(host)){useVSync=false;sleepMs=wgcIdleIntervalMs;continue;}

        float dpi=GetDpiForWindow(host)/96.f;
        if(dpi<=0)dpi=1.f;
        POINT cursor{};const bool hasCursor=GetCursorPos(&cursor)!=FALSE;
        ULONGLONG now=GetTickCount64();
        if(cursor.x!=prevCursor.x||cursor.y!=prevCursor.y){
            prevCursor=cursor;
            lastCursorMoveTick=now;
        }

        int x=0,y=0,w=0,h=0,pad=0,capW=0,capH=0;
        DG_Parameters p{};DG_DefaultParameters(&p);
        bool needRebind=false,resizing=false,jelling=false,localDragging=false,localMoving=false;
        bool cursorNear=false,inMotion=false;
        HMONITOR targetMon=initialMonitor;
#ifdef ASS_GLASS_REVIEW
        uint64_t stepReviewSeq=0;
#endif

        {
            std::lock_guard guard(stateMutex);
            pad=int(std::lround(inset*dpi));
            float dt=std::clamp((now-lastStepTick)/1000.f,.001f,.05f);lastStepTick=now;

            // Check physical LBUTTON state BEFORE moving to cursor so releasing the mouse
            // stops immediately at the release point with zero IPC delay or teleportation.
            if(dragging&&!(GetAsyncKeyState(VK_LBUTTON)&0x8000)){
                dragging=false;
                pressTarget=0.f;
                if(!reduced)jellyPressureVel-=2.0f;
            }

            SpringParam(visualWidth,widthVelocity,targetWidth*dpi,dt,440.f,16.f,13.56466f);
            SpringParam(visualHeight,heightVelocity,targetHeight*dpi,dt,420.f,13.0f,15.84298f);
            ElasticSpring(jellyPressure,jellyPressureVel,reduced?0.f:pressTarget,dt,520.f,14.5f,17.5997f);
            float targetStretchY=reduced?0.f:std::clamp(-heightVelocity*.0042f,-4.5f*dpi,4.5f*dpi);
            ElasticSpring(jellyStretchY,jellyStretchYVel,targetStretchY,dt,520.f,16.f,16.248f);

            resizing=std::abs(visualWidth-targetWidth*dpi)>.05f||std::abs(visualHeight-targetHeight*dpi)>.05f||
                std::abs(widthVelocity)>.2f||std::abs(heightVelocity)>.2f;
            jelling=std::abs(jellyPressure-pressTarget)>.003f||std::abs(jellyPressureVel)>.015f||
                std::abs(jellyStretchY)>.05f||std::abs(jellyStretchYVel)>.2f;

            w=int(std::lround(visualWidth))-2*pad;
            h=int(std::lround(visualHeight))-2*pad;
            if(w<1||h<1){useVSync=false;sleepMs=wgcIdleIntervalMs;continue;}

            capW=int(std::ceil((std::max(maxWidgetWidthDip,targetWidth)+32)*dpi))-2*pad;
            capH=int(std::ceil((std::max(maxWidgetHeightDip,targetHeight)+48)*dpi))-2*pad;
            if(capW!=capacityW||capH!=capacityH)needRebind=true;

            w=std::clamp(w,1,std::max(1,capacityW));
            h=std::clamp(h,1,std::max(1,capacityH));

            if(dragging){
                x=cursor.x-grip.x;y=cursor.y-grip.y;
                targetOrigin={x,y};anchorBottom=y+h+pad;moving=true;
            }else if(moving){
                x=targetOrigin.x;y=targetOrigin.y;anchorBottom=y+h+pad;moving=false;
            }else{
                x=lastX;y=anchorBottom-h-pad;
            }

            RECT targetRect{x,y,x+w,y+h};
            targetMon=MonitorFromRect(&targetRect,MONITOR_DEFAULTTONEAREST);
            if(targetMon!=initialMonitor)needRebind=true;

            lastX=x;lastY=y;lastW=w;lastH=h;lastPad=pad;
            localDragging=dragging;localMoving=moving;

            p.dpi_scale=dpi;p.corner_radius_dip=radius;
            p.bezel_dip=bezelWidth;p.thickness_dip=72;p.refraction_strength=distortion/100.f;p.tint=.08f;p.highlight_strength=.68f;
            p.pressure=reduced?0.f:std::clamp(jellyPressure,-1.f,1.f);
            const float halfWidth=w*.5f,halfHeight=h*.5f;
            const float cursorX=cursor.x-x-halfWidth,cursorY=cursor.y-y-halfHeight;
            const float distance=std::hypot(std::max(0.f,std::abs(cursorX)-halfWidth),std::max(0.f,std::abs(cursorY)-halfHeight));
            const float approach=hasCursor&&!reduced?std::max(0.f,1.f-distance/(hoverReachDip*dpi)):0.f;
            const float proximity=approach*approach*(3.f-2.f*approach);
            const float stretch=localDragging?0.f:proximity*hoverStretchDip;
            cursorNear=approach>0.f;
            if(cursorNear)lightCursor=cursor;
            jelling|=hoverLight.Step(proximity,dt);
            jelling|=hoverX.Step(std::clamp(cursorX/halfWidth,-1.f,1.f)*stretch,dt);
            jelling|=hoverY.Step(std::clamp(cursorY/halfHeight,-1.f,1.f)*stretch,dt);
            // Deform the glass only. The native viewport, grip and content bounds stay fixed.
            p.shape_x_px=std::clamp(hoverX.value,-hoverStretchDip,hoverStretchDip)*dpi;
            p.shape_y_px=std::clamp(jellyStretchY+hoverY.value*dpi,-5.f*dpi,5.f*dpi);
            p.pointer_presence=std::clamp(hoverLight.value,0.f,1.f);
            p.pointer_screen_x_px=p.pointer_presence>0.f?float(lightCursor.x):x+halfWidth;
            p.pointer_screen_y_px=p.pointer_presence>0.f?float(lightCursor.y):y+halfHeight;
            p.probe_count=3;p.probe_interval=10;
            for(unsigned i=0;i<3;++i)p.probes[i]={w*(.2f+.3f*i),h*.5f};

            if(requestRows){
                float footerPx=(heatBottom+heatHeight+summaryHeight+quotaHeight+sectionGap)*dpi;
                float maxRowsPx=std::max(4.f*dpi,h-footerPx-6.f*dpi);
                float rowsHeight=std::min((requestRows*rowHeight-4.f)*dpi,maxRowsPx);
                float rowsTop=std::max(4.f*dpi,h-footerPx-rowsHeight);
                float inner=std::clamp(radius-16.f,0.f,10.f)*dpi;
                constexpr float rowBackingBlurDip=9.f;
                p.materials[p.material_count++]={contentInset*dpi,rowsTop,
                    std::max(1.f,w-2*contentInset*dpi),rowsHeight,1,float(requestRows),0,4*dpi,inner,rowBackingBlurDip*dpi};
            }
            constexpr float quotaBarHeightDip=24.f,quotaGapDip=4.f,quotaRadiusDip=12.f,quotaBlurDip=7.f;
            int quotaBars=int(quotaHeight/(quotaBarHeightDip+quotaGapDip));
            if(quotaBars){
                float barsHeight=(quotaBars*quotaBarHeightDip+(quotaBars-1)*quotaGapDip)*dpi;
                p.materials[p.material_count++]={contentInset*dpi,h-heatBottom*dpi-barsHeight,
                    std::max(1.f,w-2*contentInset*dpi),barsHeight,1,float(quotaBars),0,quotaGapDip*dpi,
                    quotaRadiusDip*dpi,quotaBlurDip*dpi};
            }
            inMotion=localDragging||localMoving||resizing||jelling;
#ifdef ASS_GLASS_REVIEW
            stepReviewSeq=reviewReqSeq;
#endif
        }

        if(needRebind){
            PostRebind(targetMon,S_OK);
            useVSync=false;sleepMs=cursorSettleMs;
            continue;
        }

        bool geomChanged=x!=syncedX||y!=syncedY||w!=syncedW||h!=syncedH||pad!=syncedPad;
        bool geometryPending=geomChanged&&syncPosted.load(std::memory_order_acquire);
        bool canRender=!geometryPending;

#ifdef ASS_GLASS_REVIEW
        if(int delay=renderDelayMs.load())std::this_thread::sleep_for(std::chrono::milliseconds(delay));
        canRender=canRender&&!samplingPaused;
#endif
        if(canRender){
            HRESULT hr=DG_RenderPresentViewport(handle,x,y,w,h,&p);
            if(FAILED(hr)){
                PostRebind(nullptr,hr);
                useVSync=false;sleepMs=cursorSettleMs;
                continue;
            }
            if(hr==S_OK){
                lastPresentedTick.store(GetTickCount64(),std::memory_order_relaxed);
                if(geomChanged){
                    revealed.store(true,std::memory_order_release);
                    {
                        std::lock_guard guard(syncMutex);
                        pendingSync={x,y,w,h,pad};
                    }
                    syncPosted.store(true,std::memory_order_release);
                    if(PostMessageW(wake,msgSyncGeometry,0,0)){
                        syncedX=x;syncedY=y;syncedW=w;syncedH=h;syncedPad=pad;
                    }else{
                        syncPosted.store(false,std::memory_order_release);
                    }
                }
            }
        }

        // Decide next wait strategy AFTER rendering so fresh WGC/DXGI state determines cadence immediately:
        // - Drag/resize/jelly: lock to DwmFlush() (native monitor refresh rate).
        // - Stationary WGC (backend==2): wait on wakeEvent (pool.FrameArrived wakes in <0.1ms at full
        //   60/75/120Hz for scrolling/video!), using 16ms timer while light/cursor settles and 40ms idle fallback.
        // - Stationary DXGI (backend==1): lock to DwmFlush() during recent activity/near-cursor, 16ms idle check.
        DG_Stats latestStats{};
        uint32_t activeBackend=(DG_TryGetStats(handle,&latestStats)==S_OK)?latestStats.backend:0;
        ULONGLONG afterTick=GetTickCount64();
        bool settling=(afterTick-lastPresentedTick.load(std::memory_order_relaxed))<240;
        bool cursorActive=cursorNear&&((afterTick-lastCursorMoveTick)<250);
        if(inMotion||geometryPending){
            useVSync=true;sleepMs=0;
        }else if(activeBackend==2){
            // On WGC, pool.FrameArrived wakes wakeEvent in <0.1ms on every real desktop frame!
            // Keep timer interval >= 45ms when cursor isn't moving so stale-frame settle timers
            // never race against real incoming frames or clog the flip queue.
            useVSync=false;
            sleepMs=(cursorActive||!revealed.load(std::memory_order_acquire))?cursorSettleMs
                :settling?wgcSettleMs:wgcIdleIntervalMs;
        }else{
            useVSync=settling||cursorActive||!revealed.load(std::memory_order_acquire);
            sleepMs=useVSync?0:dxgiIdleIntervalMs;
        }
        reportedPacerMs.store(useVSync?0:sleepMs,std::memory_order_relaxed);

#ifdef ASS_GLASS_REVIEW
        if(stepReviewSeq){
            std::lock_guard guard(reviewMutex);
            reviewAckSeq=stepReviewSeq;
            reviewDone.notify_all();
        }
#endif
    }
    RoUninitialize();
}

void StartWorker(){
    StopWorker();
    if(!glass||!owner||!wakeWindow)return;
    workerStopping.store(false,std::memory_order_release);
    workerError.store(S_OK,std::memory_order_release);
    requestedMonitor.store(nullptr,std::memory_order_release);
    wakeEvent=CreateEventW(nullptr,FALSE,FALSE,nullptr);
    waitTimer=CreateWaitableTimerExW(nullptr,nullptr,CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,TIMER_ALL_ACCESS);
    if(!waitTimer)waitTimer=CreateWaitableTimerW(nullptr,FALSE,nullptr);
    DG_SetFrameWakeEvent(glass,wakeEvent);
    glassThread=std::thread(WorkerLoop,glass,owner,wakeWindow,monitor);
}

void ReleaseGlass(){
    StopWorker();
    if(glass){DG_Destroy(glass);glass=nullptr;}
    capacityW=capacityH=0;cachedStats={};revealed.store(false,std::memory_order_release);
}

void RebindGlass();
void CALLBACK RetryProc(HWND,UINT,UINT_PTR,DWORD){
    if(retryTimer){KillTimer(nullptr,retryTimer);retryTimer=0;}
    RebindGlass();
}
void ScheduleRetry(){
    if(retryTimer)KillTimer(nullptr,retryTimer);
    retryTimer=SetTimer(nullptr,0,500,RetryProc);
}

void RebindGlass(){
    DpiScope dpiContext;
    if(!IsWindow(owner))return;
    HRESULT err=workerError.exchange(S_OK);
    HMONITOR nextMon=requestedMonitor.exchange(nullptr);
    if(FAILED(err)){
        failure=err;
        ReleaseGlass();
        ScheduleRetry();
        return;
    }
    float dpi=GetDpiForWindow(owner)/96.f;if(dpi<=0)dpi=1.f;
    int pad=0,capW=0,capH=0,x=0,y=0,w=0,h=0;
    {
        std::lock_guard guard(stateMutex);
        pad=int(std::lround(inset*dpi));
        capW=int(std::ceil((std::max(maxWidgetWidthDip,targetWidth)+32)*dpi))-2*pad;
        capH=int(std::ceil((std::max(maxWidgetHeightDip,targetHeight)+48)*dpi))-2*pad;
        x=lastX;y=lastY;w=std::clamp(lastW,1,std::max(1,capW));h=std::clamp(lastH,1,std::max(1,capH));
    }
    if(capW<1||capH<1)return;
    RECT rect{x,y,x+w,y+h};
    HMONITOR mon=nextMon?nextMon:MonitorFromRect(&rect,MONITOR_DEFAULTTONEAREST);
    if(!glass||capW!=capacityW||capH!=capacityH){
        ReleaseGlass();
        HRESULT hr=DG_Create(owner,capW,capH,&glass);
        if(FAILED(hr)){failure=hr;ScheduleRetry();return;}
        {std::lock_guard guard(stateMutex);capacityW=capW;capacityH=capH;++creates;}
        monitor=mon;
        hr=DG_SelectMonitor(glass,monitor,FALSE,TRUE);
        if(FAILED(hr)){failure=hr;ReleaseGlass();ScheduleRetry();return;}
        failure=S_OK;
        StartWorker();
    }else if(mon!=monitor){
        StopWorker();
        HRESULT hr=DG_SelectMonitor(glass,mon,FALSE,TRUE);
        if(FAILED(hr)){failure=hr;ReleaseGlass();ScheduleRetry();return;}
        monitor=mon;failure=S_OK;
        StartWorker();
    }
}

void Stop(){
    if(retryTimer){KillTimer(nullptr,retryTimer);retryTimer=0;}
    {
        std::lock_guard guard(stateMutex);
        dragging=moving=false;
        jellyPressure=jellyPressureVel=pressTarget=jellyStretchY=jellyStretchYVel=0;
    }
    ReleaseGlass();
    if(wakeWindow){DestroyWindow(wakeWindow);wakeWindow=nullptr;}
    owner=nullptr;monitor=nullptr;
}

LRESULT CALLBACK WakeProc(HWND window,UINT message,WPARAM wp,LPARAM lp){
    if(message==msgSyncGeometry){
        SyncRect rect{};
        {std::lock_guard guard(syncMutex);rect=pendingSync;}
        if(owner&&glass){
            DpiScope dpiContext;
#ifdef ASS_GLASS_REVIEW
            auto t0=std::chrono::steady_clock::now();
#endif
            HRESULT hr=DG_PositionWithOwner(glass,rect.x,rect.y,rect.w,rect.h,rect.pad);
#ifdef ASS_GLASS_REVIEW
            geometryMs=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-t0).count();
#endif
            if(FAILED(hr)){
                syncPosted.store(false,std::memory_order_release);
                workerError.store(hr,std::memory_order_release);
                RebindGlass();
                return 0;
            }
            DG_EnsurePresentedVisible(glass);
            std::lock_guard guard(stateMutex);++moves;
        }
        // Accept the next geometry only after DeferWindowPos finishes.
        syncPosted.store(false,std::memory_order_release);
        return 0;
    }
    if(message==msgRebind){
        rebindPosted.store(false,std::memory_order_release);
#ifdef ASS_GLASS_REVIEW
        if(frozen)return 0;
#endif
        RebindGlass();
        return 0;
    }
    return DefWindowProcW(window,message,wp,lp);
}

void ApplyOptions(const RG_OptionsData& options){
    const auto number=[](double value,double fallback){return std::isfinite(value)?value:fallback;};
    bool wake=false;
    {
        std::lock_guard guard(stateMutex);
        float prevHeight=targetHeight,prevWidth=targetWidth;
        float prevRadius=radius,prevBezel=bezelWidth,prevDistortion=distortion;
        int prevRows=requestRows;
        const bool prevReduced=reduced;
        radius=float(std::clamp(number(options.radius,radius),8.,48.));
        bezelWidth=float(std::clamp(number(options.bezel_width,bezelWidth),6.,64.));
        distortion=float(std::clamp(number(options.distortion,distortion),0.,100.));
        inset=float(number(options.inset,inset));
        targetWidth=float(number(options.width,targetWidth));
        targetHeight=float(number(options.height,targetHeight));
        requestRows=int(std::clamp(number(options.rows,requestRows),0.,8.));
        // Hidden heatmap height is zero; the widest configured window has 90.2 DIP of heat cells.
        heatHeight=float(std::clamp(number(options.heat_height,heatHeight),0.,96.));
        summaryHeight=float(std::clamp(number(options.summary_height,0.),0.,32.));
        quotaHeight=float(std::clamp(number(options.quota_height,0.),0.,56.));
        rowHeight=float(std::clamp(number(options.row_height,rowHeight),20.,36.));
        contentInset=float(std::clamp(number(options.content_inset,contentInset),4.,24.));
        sectionGap=float(std::clamp(number(options.section_gap,sectionGap),0.,12.));
        heatBottom=float(std::clamp(number(options.heat_bottom,heatBottom),4.,24.));
        if(std::isfinite(options.reduced_motion)){
            reduced=options.reduced_motion!=0;
            motionOverridden=true;
        }
        float deltaH=targetHeight-prevHeight;
        if(owner&&prevHeight>0&&std::abs(deltaH)>=1.f){
            if(!reduced){
                float mag=std::clamp(std::abs(deltaH)/27.f,.5f,2.2f);
                jellyPressureVel+=(deltaH>0?-5.8f:5.2f)*mag;
            }
            wake=true;
        }else if(owner&&(requestRows!=prevRows||(prevWidth>0&&std::abs(targetWidth-prevWidth)>=1.f)||
            radius!=prevRadius||bezelWidth!=prevBezel||distortion!=prevDistortion||reduced!=prevReduced)){
            wake=true;
        }
    }
    if(wake)SignalWorker();
}

RG_StartResult Attach(HWND window){
    DpiScope dpiContext;
    Stop();owner=window;
    if(!IsWindow(owner)||GetWindowThreadProcessId(owner,nullptr)!=GetCurrentThreadId()){
        owner=nullptr;return RG_WRONG_WINDOW_THREAD;}
    HRESULT hr=DG_ExcludeWindowFromCapture(owner);if(FAILED(hr)){owner=nullptr;return RG_CAPTURE_EXCLUSION_FAILED;}
    int corners=1;DwmSetWindowAttribute(owner,33,&corners,sizeof(corners));
    WNDCLASSW wc{};wc.lpfnWndProc=WakeProc;wc.hInstance=GetModuleHandleW(nullptr);wc.lpszClassName=L"ASSGlassFrameReady";
    if(!RegisterClassW(&wc)&&GetLastError()!=ERROR_CLASS_ALREADY_EXISTS){Stop();return RG_WAKE_CLASS_FAILED;}
    wakeWindow=CreateWindowExW(0,wc.lpszClassName,L"",0,0,0,0,0,HWND_MESSAGE,nullptr,wc.hInstance,nullptr);
    if(!wakeWindow){Stop();return RG_WAKE_WINDOW_FAILED;}
    BOOL animations=TRUE;
    if(!motionOverridden&&SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION,0,&animations,0))reduced=!animations;
    RECT client{};GetClientRect(owner,&client);float dpi=GetDpiForWindow(owner)/96.f;if(dpi<=0)dpi=1.f;
    POINT origin{};ClientToScreen(owner,&origin);
    {
        std::lock_guard guard(stateMutex);
        int pad=int(std::lround(inset*dpi));
        anchorBottom=origin.y+client.bottom;
        visualWidth=float(client.right);visualHeight=float(client.bottom);widthVelocity=heightVelocity=0;
        jellyPressure=jellyPressureVel=pressTarget=jellyStretchY=jellyStretchYVel=0;
        if(targetWidth<=0)targetWidth=visualWidth/dpi;
        if(targetHeight<=0)targetHeight=visualHeight/dpi;
        lastX=origin.x+pad;lastY=origin.y+pad;
        lastW=std::max(1,int(std::lround(visualWidth))-2*pad);
        lastH=std::max(1,int(std::lround(visualHeight))-2*pad);
        lastPad=pad;
        lastStepTick=GetTickCount64();
        lastPresentedTick.store(lastStepTick,std::memory_order_relaxed);
    }
    failure=S_OK;
    RebindGlass();
    return RG_STARTED;
}

void BeginDrag(){
    DpiScope dpiContext;
#ifdef ASS_GLASS_REVIEW
    if(frozen)return;
#endif
    if(owner&&(GetAsyncKeyState(VK_LBUTTON)&0x8000)){
        POINT cursor{},origin{};GetCursorPos(&cursor);ClientToScreen(owner,&origin);float dpi=GetDpiForWindow(owner)/96.f;if(dpi<=0)dpi=1.f;
        {
            std::lock_guard guard(stateMutex);
            int pad=int(std::lround(inset*dpi));
            grip={cursor.x-origin.x-pad,cursor.y-origin.y-pad};
            dragging=true;pressTarget=reduced?0.f:.22f;
        }
        SignalWorker();
    }
}

void FinishDrag(){
    bool wake=false;
    {
        std::lock_guard guard(stateMutex);
        if(dragging){
            dragging=false;
            if(!reduced)jellyPressureVel-=2.0f;
            wake=true;
        }
        pressTarget=0.f;
    }
    if(wake)SignalWorker();
}

RG_StatsData ReadStats(){
    DpiScope dpiContext;
    if(glass)DG_TryGetStats(glass,&cachedStats);
    DG_Stats s=cachedStats;
    std::lock_guard guard(stateMutex);
    return {
        s.submitted,s.presented,s.captured,s.probe_readback_bytes,
        creates,moves,s.light_history_resets,
        s.capture_ms,s.gpu_ms,s.render_to_present_ms,s.source_age_ms,(s.probe_luminance[0]+s.probe_luminance[1]+s.probe_luminance[2])/3.,
        s.backend,static_cast<uint32_t>(failure),static_cast<uint32_t>(s.last_capture_error),dragging?1u:0u,
        s.presented_x_px,s.presented_y_px,s.presented_width_px,s.presented_height_px,reportedPacerMs.load(std::memory_order_relaxed)
    };
}
}

#ifdef ASS_GLASS_HOST_EXPORTS
int32_t __cdecl RG_Start(void* hwnd){return Attach(static_cast<HWND>(hwnd));}
void __cdecl RG_Stop(void){Stop();}
void __cdecl RG_Options(const RG_OptionsData* options){if(options)ApplyOptions(*options);}
void __cdecl RG_Drag(void){BeginDrag();}
void __cdecl RG_EndDrag(void){FinishDrag();}
void __cdecl RG_Stats(RG_StatsData* stats){if(stats)*stats=ReadStats();}
#endif

#ifdef ASS_GLASS_NODE
namespace {
napi_value Undefined(napi_env env){napi_value v;napi_get_undefined(env,&v);return v;}
double Number(napi_env env,napi_value object,const char* name){
    napi_value v;double value;
    return napi_get_named_property(env,object,name,&v)==napi_ok&&napi_get_value_double(env,v,&value)==napi_ok
        ?value:std::numeric_limits<double>::quiet_NaN();
}
void Put(napi_env env,napi_value o,const char* key,double value){napi_value v;napi_create_double(env,value,&v);napi_set_named_property(env,o,key,v);}

napi_value Options(napi_env env,napi_callback_info info){
    size_t n=1;napi_value args[1];napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if(n){
        const auto get=[&](const char* name){return Number(env,args[0],name);};
        ApplyOptions({get("radius"),get("bezelWidth"),get("distortion"),get("inset"),get("width"),get("height"),get("rows"),
            get("heatHeight"),get("summaryHeight"),get("quotaHeight"),get("rowHeight"),get("contentInset"),get("sectionGap"),get("heatBottom"),get("reducedMotion")});
    }
    return Undefined(env);
}

napi_value Start(napi_env env,napi_callback_info info){
    size_t n=1;napi_value args[1];napi_get_cb_info(env,info,&n,args,nullptr,nullptr);void* bytes=nullptr;size_t size=0;
    if(!n||napi_get_buffer_info(env,args[0],&bytes,&size)!=napi_ok||size<sizeof(HWND)){napi_throw_error(env,nullptr,"Invalid widget window handle");return nullptr;}
    HWND window=nullptr;std::memcpy(&window,bytes,sizeof(window));
    const auto status=Attach(window);
    if(status==RG_STARTED)return Undefined(env);
    const char* message="";
    switch(status){
        case RG_WRONG_WINDOW_THREAD:message="Glass must attach on the widget UI thread";break;
        case RG_CAPTURE_EXCLUSION_FAILED:message="Could not exclude widget from desktop capture";break;
        case RG_WAKE_CLASS_FAILED:message="Glass wake window registration failed";break;
        case RG_WAKE_WINDOW_FAILED:message="Glass wake window creation failed";break;
        default:message="Glass startup failed";break;
    }
    napi_throw_error(env,nullptr,message);return nullptr;
}
napi_value End(napi_env env,napi_callback_info){Stop();return Undefined(env);}
napi_value Drag(napi_env env,napi_callback_info){BeginDrag();return Undefined(env);}
napi_value EndDrag(napi_env env,napi_callback_info){FinishDrag();return Undefined(env);}

napi_value Stats(napi_env env,napi_callback_info){
    const RG_StatsData s=ReadStats();
    napi_value result;napi_create_object(env,&result);
    Put(env,result,"submitted",double(s.submitted));Put(env,result,"presented",double(s.presented));Put(env,result,"captured",double(s.captured));
    Put(env,result,"backend",s.backend);Put(env,result,"error",s.error);
    Put(env,result,"lastCaptureError",s.last_capture_error);
    Put(env,result,"captureMs",s.capture_ms);Put(env,result,"gpuMs",s.gpu_ms);Put(env,result,"readbackBytes",double(s.readback_bytes));
    Put(env,result,"renderToPresentMs",s.render_to_present_ms);Put(env,result,"sourceAgeMs",s.source_age_ms);
    Put(env,result,"luminance",s.luminance);
    Put(env,result,"creates",double(s.creates));Put(env,result,"moves",double(s.moves));
    Put(env,result,"dragging",s.dragging);
    Put(env,result,"x",s.x);Put(env,result,"y",s.y);
    Put(env,result,"width",s.width);Put(env,result,"height",s.height);
    Put(env,result,"lightHistoryResets",double(s.light_history_resets));
    Put(env,result,"pacerMs",s.pacer_ms);
#ifdef ASS_GLASS_REVIEW
    DpiScope dpiContext;
    int localAnchorBottom=0;
    {std::lock_guard guard(stateMutex);localAnchorBottom=anchorBottom;}
    if(owner){POINT origin{};RECT client{},surface{};ClientToScreen(owner,&origin);GetClientRect(owner,&client);
        int pad=int(std::lround(inset*GetDpiForWindow(owner)/96.f));
        Put(env,result,"ownerX",origin.x+pad);Put(env,result,"ownerY",origin.y+pad);
        Put(env,result,"ownerBottom",origin.y+client.bottom);Put(env,result,"ownerHeight",client.bottom);
        Put(env,result,"anchorBottom",localAnchorBottom);
        if(glass){GetWindowRect(DG_GetCompositionWindow(glass),&surface);
            Put(env,result,"surfaceX",surface.left);Put(env,result,"surfaceY",surface.top);
            Put(env,result,"surfaceTopmost",(GetWindowLongPtrW(DG_GetCompositionWindow(glass),GWL_EXSTYLE)&WS_EX_TOPMOST)!=0);}
        Put(env,result,"ownerTopmost",(GetWindowLongPtrW(owner,GWL_EXSTYLE)&WS_EX_TOPMOST)!=0);
        Put(env,result,"geometryMs",geometryMs);}
#endif
    return result;
}
#ifdef ASS_GLASS_REVIEW
napi_value ReviewDelay(napi_env env,napi_callback_info info){
    size_t n=1;napi_value args[1];int32_t value=0;napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if(n&&napi_get_value_int32(env,args[0],&value)==napi_ok)renderDelayMs=std::clamp(value,0,250);return Undefined(env);
}
napi_value ReviewSampling(napi_env env,napi_callback_info info){
    size_t n=1;napi_value args[1];napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if(n)napi_get_value_bool(env,args[0],&samplingPaused);return Undefined(env);
}
napi_value ReviewOrigin(napi_env env,napi_callback_info info){
    DpiScope dpiContext;
    size_t n=2;napi_value args[2];napi_get_cb_info(env,info,&n,args,nullptr,nullptr);int32_t x=0,y=0;
    if(n<2||napi_get_value_int32(env,args[0],&x)!=napi_ok||napi_get_value_int32(env,args[1],&y)!=napi_ok)return Undefined(env);
    if(owner&&!frozen){
        uint64_t targetSeq=0;
        {std::lock_guard guard(stateMutex);targetOrigin={x,y};moving=true;targetSeq=++reviewReqSeq;}
        SignalWorker();
        {std::unique_lock guard(reviewMutex);reviewDone.wait_for(guard,std::chrono::milliseconds(25),[&]{return reviewAckSeq>=targetSeq;});}
        // Apply pending geometry immediately for test inspection.
        if(glass){
            SyncRect r{};{std::lock_guard guard(syncMutex);r=pendingSync;}
            if(r.w>0&&r.h>0){
                auto t0=std::chrono::steady_clock::now();
                DG_PositionWithOwner(glass,r.x,r.y,r.w,r.h,r.pad);
                geometryMs=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-t0).count();
            }
        }
    }
    napi_value result=Stats(env,info);POINT point{};if(owner)ClientToScreen(owner,&point);
    int pad=owner?int(std::lround(inset*GetDpiForWindow(owner)/96.f)):0;
    Put(env,result,"ownerX",point.x+pad);Put(env,result,"ownerY",point.y+pad);return result;
}
napi_value Review(napi_env env,napi_callback_info info){
    size_t n=1;napi_value args[1];napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    bool value=false;if(n)napi_get_value_bool(env,args[0],&value);frozen=value;
    if(owner&&glass){HWND surface=DG_GetCompositionWindow(glass);
        if(value){StopWorker();SetWindowDisplayAffinity(owner,WDA_NONE);SetWindowDisplayAffinity(surface,WDA_NONE);}
        else{DG_ExcludeWindowFromCapture(owner);DG_ExcludeWindowFromCapture(surface);StartWorker();}
    }return Undefined(env);
}
#endif
void Cleanup(void*){Stop();}
}
NAPI_MODULE_INIT(){
    const napi_property_descriptor methods[]={{"start",nullptr,Start},{"stop",nullptr,End},{"options",nullptr,Options},{"drag",nullptr,Drag},{"endDrag",nullptr,EndDrag},{"stats",nullptr,Stats}};
    napi_define_properties(env,exports,sizeof(methods)/sizeof(methods[0]),methods);napi_add_env_cleanup_hook(env,Cleanup,nullptr);
#ifdef ASS_GLASS_REVIEW
    const napi_property_descriptor review={"review",nullptr,Review};napi_define_properties(env,exports,1,&review);
    const napi_property_descriptor origin={"reviewOrigin",nullptr,ReviewOrigin};napi_define_properties(env,exports,1,&origin);
    const napi_property_descriptor sampling={"reviewSampling",nullptr,ReviewSampling};napi_define_properties(env,exports,1,&sampling);
    const napi_property_descriptor delay={"reviewDelay",nullptr,ReviewDelay};napi_define_properties(env,exports,1,&delay);
#endif
    return exports;
}
#endif
