package com.networth.widget

import android.app.Application

class NetWorthApp : Application() {
    override fun onCreate() {
        super.onCreate()
        RefreshWorker.schedulePeriodic(this)
    }
}
