import cors from 'cors';
import express, { Application } from 'express';
import globalErrorHandler from './middlewares/globalErrorhandler';
import notFound from './middlewares/notFound';
import router from './routes';
import cookieParser from 'cookie-parser';
import config from './config';

const app: Application = express();

//parsers
app.use(express.json());
app.use(cors({ origin: config.cors_origins, credentials: true }));
app.use(cookieParser());

// application routes
app.use('/api/v1', router);

// Used by the Docker health check and uptime monitors.
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/', (req, res) => {
  res.status(200).json({
    message: 'Welcome to the API Service',
  });
});

app.use(globalErrorHandler);

//Not Found
app.use(notFound);

export default app;
