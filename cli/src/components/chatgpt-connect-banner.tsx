import React, { useEffect, useRef, useState } from 'react'
import { useKeyboard } from '@opentui/react'

import { MultilineInput } from './multiline-input'
import { createTextPasteHandler } from '../utils/strings'
import { safeOpen } from '../utils/open-url'

import { Button } from './button'
import { useTheme } from '../hooks/use-theme'
import { useChatStore } from '../state/chat-store'
import {
  connectChatGptOAuth,
  disconnectChatGptOAuth,
  exchangeChatGptCodeForTokens,
  getChatGptOAuthStatus,
  stopChatGptOAuthServer,
} from '../utils/chatgpt-oauth'
import { notifyProviderRoutingChanged } from '../utils/provider-setup'
import { BORDER_CHARS } from '../utils/ui-constants'

import type { KeyEvent } from '@opentui/core'

type FlowState =
  | 'checking'
  | 'not-connected'
  | 'waiting-for-code'
  | 'connected'
  | 'error'

export const ChatGptConnectBanner = ({
  onClose,
  onConfigure,
  dependencies = {
    connect: connectChatGptOAuth,
    exchange: exchangeChatGptCodeForTokens,
    status: getChatGptOAuthStatus,
    stop: stopChatGptOAuthServer,
    open: safeOpen,
  },
}: {
  onClose?: () => void
  onConfigure?: () => void
  dependencies?: {
    connect: typeof connectChatGptOAuth
    exchange: typeof exchangeChatGptCodeForTokens
    status: typeof getChatGptOAuthStatus
    stop: typeof stopChatGptOAuthServer
    open: typeof safeOpen
  }
} = {}) => {
  const theme = useTheme()
  const setInputMode = useChatStore((state) => state.setInputMode)
  const flowRevision = useRef(0)
  const mounted = useRef(true)
  const [callback, setCallback] = useState('')
  const [callbackCursor, setCallbackCursor] = useState(0)
  const [exchanging, setExchanging] = useState(false)
  const exchangeOwner = useRef<symbol | null>(null)
  const [browserOpened, setBrowserOpened] = useState<boolean | null>(null)
  const [flowState, setFlowState] = useState<FlowState>('checking')
  const [error, setError] = useState<string | null>(null)
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const [isCloseHovered, setIsCloseHovered] = useState(false)
  const [isAutoConfigHovered, setIsAutoConfigHovered] = useState(false)
  const [isDisconnectHovered, setIsDisconnectHovered] = useState(false)
  const [isConnectHovered, setIsConnectHovered] = useState(false)
  const [isRetryHovered, setIsRetryHovered] = useState(false)

  const handleConnect = () => {
    const revision = ++flowRevision.current
    exchangeOwner.current = null
    setExchanging(false)
    setFlowState('waiting-for-code')
    setError(null)
    setCallback('')
    setCallbackCursor(0)
    setBrowserOpened(null)
    const result = dependencies.connect()
    setAuthUrl(result.authUrl)
    void result.browserOpened.then((opened) => {
      if (mounted.current && revision === flowRevision.current)
        setBrowserOpened(opened)
    })
    void result.credentials
      .then(() => {
        if (!mounted.current || revision !== flowRevision.current) return
        notifyProviderRoutingChanged()
        setFlowState('connected')
      })
      .catch(() => {
        if (!mounted.current || revision !== flowRevision.current) return
        setError('Could not connect to ChatGPT. Retry or cancel.')
        setFlowState('error')
      })
  }

  useEffect(() => {
    mounted.current = true
    if (!dependencies.status().connected) handleConnect()
    else setFlowState('connected')
    return () => {
      mounted.current = false
      flowRevision.current++
      dependencies.stop()
    }
  }, [])

  const handleCallback = async (submittedValue = callback) => {
    if (!submittedValue.trim() || exchangeOwner.current) return
    const owner = Symbol('callback-exchange')
    exchangeOwner.current = owner
    const revision = flowRevision.current
    setExchanging(true)
    setError(null)
    const value = submittedValue
    setCallback('')
    setCallbackCursor(0)
    try {
      await dependencies.exchange(value, undefined, {
        isAbandoned: () =>
          !mounted.current || revision !== flowRevision.current,
      })
      if (!mounted.current || revision !== flowRevision.current) return
      // Ignore the loopback promise rejection caused by disposing its server.
      flowRevision.current++
      dependencies.stop()
      notifyProviderRoutingChanged()
      setFlowState('connected')
    } catch {
      if (mounted.current && revision === flowRevision.current)
        setError('Callback exchange failed. Verify the current callback or retry.')
    } finally {
      if (exchangeOwner.current === owner) {
        exchangeOwner.current = null
        if (mounted.current) setExchanging(false)
      }
    }
  }

  const handleDisconnect = () => {
    exchangeOwner.current = null
    setExchanging(false)
    disconnectChatGptOAuth()
    notifyProviderRoutingChanged()
    setFlowState('not-connected')
  }

  useKeyboard((key: KeyEvent) => {
    if (key.name === 'escape') {
      key.preventDefault()
      handleClose()
      return
    }
    if (key.name === 'd' && flowState === 'connected') {
      key.preventDefault()
      handleDisconnect()
      return
    }
    if (key.name !== 'return' && key.name !== 'enter') return
    key.preventDefault()
    if (flowState === 'error' || flowState === 'not-connected') {
      handleConnect()
    } else if (flowState === 'connected') {
      onConfigure?.()
    }
  })

  const panelStyle = {
    width: '100%' as const,
    borderStyle: 'single' as const,
    borderColor: theme.border,
    customBorderChars: BORDER_CHARS,
    paddingLeft: 1,
    paddingRight: 1,
  }

  const actionButtonStyle = {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    paddingLeft: 1,
    paddingRight: 1,
    borderStyle: 'single' as const,
    borderColor: theme.border,
    customBorderChars: BORDER_CHARS,
  }

  const handleClose = () => {
    flowRevision.current++
    dependencies.stop()
    setInputMode('default')
    onClose?.()
  }

  const closeButton = (
    <Button
      onClick={handleClose}
      onMouseOver={() => setIsCloseHovered(true)}
      onMouseOut={() => setIsCloseHovered(false)}
    >
      <text style={{ fg: isCloseHovered ? theme.error : theme.muted }}>x</text>
    </Button>
  )

  if (flowState === 'connected') {
    const statusText = 'ChatGPT connected · Routes unchanged'

    return (
      <box
        style={{ ...panelStyle, flexDirection: 'column' }}
      >
        <text style={{ fg: theme.foreground }}>{statusText}</text>
        <box style={{ flexDirection: 'row', gap: 1, alignItems: 'center' }}>
          {onConfigure && (
            <Button
              style={{
                ...actionButtonStyle,
                borderColor: isAutoConfigHovered
                  ? theme.foreground
                  : theme.border,
              }}
              onClick={onConfigure}
              onMouseOver={() => setIsAutoConfigHovered(true)}
              onMouseOut={() => setIsAutoConfigHovered(false)}
            >
              <text wrapMode="none">
                <span fg={theme.success}>Review setup (Enter)</span>
              </text>
            </Button>
          )}
          <Button
            style={{
              ...actionButtonStyle,
              borderColor: isDisconnectHovered
                ? theme.foreground
                : theme.border,
            }}
            onClick={handleDisconnect}
            onMouseOver={() => setIsDisconnectHovered(true)}
            onMouseOut={() => setIsDisconnectHovered(false)}
          >
            <text wrapMode="none">
              <span fg={theme.muted}>Disconnect</span>
            </text>
          </Button>
          {closeButton}
        </box>
      </box>
    )
  }

  if (flowState === 'error') {
    return (
      <box
        style={{
          ...panelStyle,
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <text style={{ fg: theme.error, flexShrink: 1 }}>
          {error ?? 'Unknown error'}
        </text>
        <box style={{ flexDirection: 'row', gap: 1, alignItems: 'center' }}>
          <Button
            style={{
              ...actionButtonStyle,
              borderColor: isRetryHovered ? theme.foreground : theme.border,
            }}
            onClick={handleConnect}
            onMouseOver={() => setIsRetryHovered(true)}
            onMouseOut={() => setIsRetryHovered(false)}
          >
            <text wrapMode="none">
              <span fg={theme.foreground}>Retry</span>
            </text>
          </Button>
          {closeButton}
        </box>
      </box>
    )
  }

  if (flowState === 'waiting-for-code') {
    return (
      <box style={{ ...panelStyle, flexDirection: 'column' }}>
        <box
          style={{
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <text style={{ fg: theme.foreground }}>Connecting to ChatGPT...</text>
          {closeButton}
        </box>
        <text style={{ fg: theme.muted }}>
          {browserOpened === false
            ? 'Browser could not open. Open the URL below on your browser.'
            : 'Sign in via your browser. Remote terminal: paste the callback URL below.'}
        </text>
        {authUrl ? <text style={{ fg: theme.muted }}>{authUrl}</text> : null}
        {error && <text fg={theme.error}>{error}</text>}
        <MultilineInput
          value={callback}
          onChange={({ text, cursorPosition }) => {
            setCallback(text)
            setCallbackCursor(cursorPosition)
          }}
          onSubmit={(input) => void handleCallback(input?.text)}
          onPaste={createTextPasteHandler(
            callback,
            callbackCursor,
            ({ text, cursorPosition }) => {
              setCallback(text)
              setCallbackCursor(cursorPosition)
            },
          )}
          placeholder={
            exchanging
              ? 'Exchanging callback…'
              : 'Paste callback URL or authorization code'
          }
          focused={!exchanging}
          cursorPosition={callbackCursor}
          minHeight={1}
          maxHeight={2}
          onKeyIntercept={(key) => {
            if (key.name === 'escape') {
              handleClose()
              return true
            }
            return false
          }}
        />
        <box style={{ flexDirection: 'row' }}>
          <Button onClick={() => void handleCallback()}>
            <text fg={theme.primary}>Submit callback</text>
          </Button>
          <Button
            onClick={() => {
              if (authUrl)
                void dependencies.open(authUrl).then(setBrowserOpened)
            }}
          >
            <text fg={theme.primary}>Open browser again</text>
          </Button>
          <Button onClick={handleClose}>
            <text fg={theme.muted}>Cancel (Esc)</text>
          </Button>
        </box>
      </box>
    )
  }

  if (flowState === 'not-connected') {
    return (
      <box
        style={{
          ...panelStyle,
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <Button
          style={{
            ...actionButtonStyle,
            borderColor: isConnectHovered ? theme.foreground : theme.border,
          }}
          onClick={handleConnect}
          onMouseOver={() => setIsConnectHovered(true)}
          onMouseOut={() => setIsConnectHovered(false)}
        >
          <text wrapMode="none">
            <span fg={theme.link}>Connect to ChatGPT</span>
          </text>
        </Button>
        {closeButton}
      </box>
    )
  }

  return null
}

export async function handleChatGptAuthCode(code: string): Promise<{
  success: boolean
  message: string
}> {
  try {
    await exchangeChatGptCodeForTokens(code)
    stopChatGptOAuthServer()
    notifyProviderRoutingChanged()
    return {
      success: true,
      message: 'ChatGPT connected. Routes are unchanged. Run /setup codex to review model routing.',
    }
  } catch {
    return {
      success: false,
      message: 'Failed to exchange ChatGPT authorization code.',
    }
  }
}
