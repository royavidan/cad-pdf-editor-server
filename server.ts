import express, { Request, Response } from 'express';
import multer from 'multer';
import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { createProxyMiddleware } from 'http-proxy-middleware';

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

// Setup multer for memory storage (file buffer)
const upload = multer({ storage: multer.memoryStorage() });

// Read API key from environment
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error('Missing GEMINI_API_KEY in .env file');
    process.exit(1);
}

// Initialize Gemini API
const genAI = new GoogleGenerativeAI(apiKey);

// Setup proxy for frontend
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3001';


app.post('/extract', upload.single('pdf'), async (req: Request, res: Response): Promise<any> => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No PDF file uploaded. Field name must be "pdf".' });
        }

        if (req.file.mimetype !== 'application/pdf') {
            return res.status(400).json({ error: 'Uploaded file is not a PDF.' });
        }

        // Read prompt from the configured path
        const promptPath = process.env.PROMPT_PATH || path.join(__dirname, '..', 'prompt.txt');
        
        let promptText = '';
        if (fs.existsSync(promptPath)) {
            promptText = fs.readFileSync(promptPath, 'utf8');
            console.log(`Using prompt file: ${promptPath}`);
        } else {
            return res.status(500).json({ error: `Prompt file not found at ${promptPath}` });
        }

        const model = genAI.getGenerativeModel({ model: 'gemini-3.1-pro' });
        
        const pdfPart = {
            inlineData: {
                data: req.file.buffer.toString('base64'),
                mimeType: 'application/pdf'
            }
        };

        console.log('Sending to Gemini for evaluation...');
        const result = await model.generateContent([promptText, pdfPart]);
        const response = await result.response;
        const text = response.text();
        
        // Try to parse JSON from the text
        let jsonResult = null;
        const match = text.match(/```(?:json)?\n([\s\S]*?)\n```/);
        
        try {
            if (match) {
                jsonResult = JSON.parse(match[1]);
            } else {
                // Attempt to find array if code block is missing
                const start = text.indexOf('[');
                const end = text.lastIndexOf(']') + 1;
                if (start !== -1 && end !== 0) {
                    jsonResult = JSON.parse(text.substring(start, end));
                } else {
                    jsonResult = JSON.parse(text);
                }
            }
        } catch (e: any) {
            // If parsing fails, just return the raw text
            return res.status(200).json({ rawText: text, parseError: e.message });
        }

        res.status(200).json(jsonResult);
    } catch (error: any) {
        console.error('Error processing request:', error);
        res.status(500).json({ error: error.message });
    }
});

// Proxy all other requests to the frontend server
app.use('*', createProxyMiddleware({
    target: frontendUrl,
    changeOrigin: true,
    ws: true, // Support WebSockets (used by Vite HMR)
}));

app.listen(port, () => {
    console.log(`Server listening on port ${port}`);
});
