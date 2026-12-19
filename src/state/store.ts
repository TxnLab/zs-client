import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import conversationReducer from './conversation/slice.ts'
import { serializableCheck } from './serializable.ts'

export const listenerMiddleware = createListenerMiddleware()

export const store = configureStore({
  reducer: {
    conversation: conversationReducer,
  },
  middleware: (getDefault) =>
    getDefault({
      serializableCheck,
    }).prepend(listenerMiddleware.middleware),
  devTools: import.meta.env.DEV ? { maxAge: 500, trace: false } : false,
})

export type AppStore = typeof store
export type RootState = ReturnType<typeof store.getState>
export type AppDispatch = typeof store.dispatch

export const startAppListening = listenerMiddleware.startListening.withTypes<
  RootState,
  AppDispatch
>()
