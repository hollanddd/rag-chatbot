#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { RagChatbotStack } from "../stacks/rag-chatbot-stack";

const app = new cdk.App();

new RagChatbotStack(app, "RagChatbotStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || "us-east-1",
  },
  stackName: "rag-chatbot-production",
  description: "RAG-powered chatbot with Claude 3 Sonnet on AWS",
});

