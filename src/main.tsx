/**
 * נקודת כניסה לאפליקציה
 */

import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import { ErrorBoundary } from './components/common/ErrorBoundary/ErrorBoundary'
import { FirebaseConfigCheck } from './components/common/FirebaseConfigCheck/FirebaseConfigCheck'
import { localDataReady } from './services/firebase/config'
import { finishPendingPushUnregister } from './services/notifications/fcmService'
import './styles/globals.css'

// מחיקה מקומית שנשארה מההתנתקות הקודמת מסתיימת לפני שמשהו נקרא מהמכשיר
// (`localData.ts`). בלי מחיקה כזו ה-promise כבר נפתר, ואין המתנה
void localDataReady.then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <FirebaseConfigCheck>
          <App />
        </FirebaseConfigCheck>
      </ErrorBoundary>
    </React.StrictMode>,
  )
  // ביטול רישום להתראות שלא הגיע ל-FCM בהתנתקות הקודמת (v1.44.6): גם אם אף
  // אחד לא מתחבר, המכשיר לא ימשיך לקבל את התזכורות של מי שיצא
  void finishPendingPushUnregister()
})
