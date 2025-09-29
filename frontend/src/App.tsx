import React, { useState, useEffect, useRef } from 'react';
import { Amplify } from 'aws-amplify';
import { fetchAuthSession } from 'aws-amplify/auth';
import { withAuthenticator } from '@aws-amplify/ui-react';
import '@aws-amplify/ui-react/styles.css';
import ChatInterface from './components/ChatInterface';
import DocumentUpload from './components/DocumentUpload';
import { WebSocketService } from './services/websocket';
import './App.css';

// Configure Amplify
Amplify.configure({
  Auth: {
    Cognito: {
      userPoolId: process.env.REACT_APP_USER_POOL_ID!,
      userPoolClientId: process.env.REACT_APP_USER_POOL_CLIENT_ID!,
    }
  }
});

interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  cached?: boolean;
  sources?: Array<{
    document_id: string;
    score: number;
    metadata: any;
  }>;
}

function App({ signOut, user }: any) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const [sessionId] = useState(() => `session-${Date.now()}`);
  const [userToken, setUserToken] = useState<string>('');
  const wsService = useRef<WebSocketService | null>(null);

  useEffect(() => {
    // Initialize WebSocket connection and get user token
    const initWebSocket = async () => {
      try {
        const session = await fetchAuthSession();
        const token = session.tokens?.idToken?.toString();

        if (!token) {
          console.error('No ID token found in session:', session);
          throw new Error('No ID token found');
        }

        // Store token for other components
        setUserToken(token);

        wsService.current = new WebSocketService(
          process.env.REACT_APP_WEBSOCKET_URL!,
          token,
          {
            onOpen: () => setIsConnected(true),
            onClose: () => setIsConnected(false),
            onMessage: handleWebSocketMessage,
            onError: (error) => console.error('WebSocket error:', error)
          }
        );

        wsService.current.connect();
      } catch (error) {
        console.error('Failed to initialize WebSocket:', error);
      }
    };

    initWebSocket();

    return () => {
      wsService.current?.disconnect();
    };
  }, [user]);

  const handleWebSocketMessage = (data: any) => {
    if (data.type === 'message') {
      const message: Message = {
        id: `msg-${Date.now()}`,
        role: 'assistant',
        content: data.message,
        timestamp: Date.now(),
        cached: data.cached,
        sources: data.sources
      };
      setMessages(prev => [...prev, message]);
    } else if (data.type === 'status') {
      // Update status indicator
      console.log('Status:', data.message);
    } else if (data.type === 'error') {
      const errorMessage: Message = {
        id: `msg-${Date.now()}`,
        role: 'system',
        content: `Error: ${data.message}`,
        timestamp: Date.now()
      };
      setMessages(prev => [...prev, errorMessage]);
    }
  };

  const handleSendMessage = (content: string) => {
    if (!isConnected || !wsService.current) {
      alert('Not connected to server');
      return;
    }

    // Add user message to UI
    const userMessage: Message = {
      id: `msg-${Date.now()}`,
      role: 'user',
      content,
      timestamp: Date.now()
    };
    setMessages(prev => [...prev, userMessage]);

    // Send message through WebSocket
    wsService.current.sendMessage({
      action: 'sendMessage',
      message: content,
      userId: user.username,
      sessionId
    });
  };

  const handleUploadComplete = (documentId: string) => {
    const notification: Message = {
      id: `msg-${Date.now()}`,
      role: 'system',
      content: `Document uploaded successfully (ID: ${documentId}). Processing may take a few minutes.`,
      timestamp: Date.now()
    };
    setMessages(prev => [...prev, notification]);
  };

  return (
    <div className="app">
      <header className="app-header">
        <h1>RAG Chatbot</h1>
        <div className="header-actions">
          <span className={`connection-status ${isConnected ? 'connected' : 'disconnected'}`}>
            {isConnected ? '● Connected' : '○ Disconnected'}
          </span>
          <span className="username">{user.username}</span>
          <button onClick={signOut} className="sign-out-btn">Sign Out</button>
        </div>
      </header>

      <main className="app-main">
        <aside className="sidebar">
          <DocumentUpload
            apiUrl={process.env.REACT_APP_REST_API_URL!}
            token={userToken}
            onUploadComplete={handleUploadComplete}
          />
        </aside>

        <section className="chat-section">
          <ChatInterface
            messages={messages}
            onSendMessage={handleSendMessage}
            isConnected={isConnected}
          />
        </section>

      </main>
    </div>
  );
}

export default withAuthenticator(App);
